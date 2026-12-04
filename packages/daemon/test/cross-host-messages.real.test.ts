import { DeliveryAttributionLedger } from "../src/domain/seat-messaging/delivery-attribution.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { targetNode, targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
// Seat Messaging S4h on two real daemons: createDaemon with its real routes and pump on each side, a private core, the real relay, and a stub
// agent. "Old" is a real older build, exported from git at OLD_BUILD (the S4a tip: the pump, no accept route and no capability), run from its own
// source on the same database, so a mixed pair is two builds, not a flag.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hcTerminalName } from "../src/adapters/hc-seat.js";
import { seatGateFolder, seatGateRoot } from "../src/adapters/hook-seen-store.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { crossHostMessageId, farSeatName } from "../src/domain/seat-messaging/far-daemon.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { HC, PrivateCore, until } from "./hc-private-core.js";
import { claimTestPort, probeStablePort } from "./helpers/test-ports.js";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { readOrCreateTerminalToken } from "../src/adapters/terminal-token-file.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

const OLD_BUILD = "72f894b1f0f5b0b80ffec3a60b847ca5b6ade741";
const here = dirname(fileURLToPath(import.meta.url));
const DAEMON_PACKAGE = resolve(here, "..");
const REPO = resolve(here, "../../..");
const CHILD = "test/helpers/delivery-daemon.ts";
const CLI = resolve(here, "../../cli/src/index.ts");
const SEATPY = resolve(here, "helpers/delivery-seat.py");
const RELAY = resolve(here, "../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs");
const TOKEN = "cross-host-token";
const NEAR_HOST = "near-host";
const FAR_HOST = "far-host";
let serial = 0;

const gitHasOldBuild = spawnSync("git", ["-C", REPO, "cat-file", "-e", `${OLD_BUILD}^{commit}`]).status === 0;

describe.skipIf(!HC || !gitHasOldBuild)("a message across two real daemons", () => {
  const core = new PrivateCore("xh");
  let children: ChildProcess[] = [];
  let oldPackage = "";
  let CODEX_SEAT = "";

  beforeAll(() => {
    expect(Buffer.byteLength(core.socketPath)).toBeLessThan(103);
    expect(core.socketPath.startsWith(`${core.root}/`)).toBe(true);
    CODEX_SEAT = join(core.root, "codex-seat.py");
    copyFileSync(SEATPY, CODEX_SEAT);
    core.start();
    const old = join(core.root, "old");
    mkdirSync(old);
    const archive = join(core.root, "old.tar");
    expect(spawnSync("git", ["-C", REPO, "archive", "--format=tar", "-o", archive, OLD_BUILD, "packages/daemon", "tsconfig.base.json"]).status).toBe(0);
    expect(spawnSync("tar", ["-xf", archive, "-C", old]).status).toBe(0);
    symlinkSync(join(REPO, "node_modules"), join(old, "node_modules"));
    // workspaces-o9o.125: the old build declared @hono/node-server 1 and imports @hono/node-ws; today's daemon has node-server 2 and no
    // node-ws. Its node_modules is today's daemon modules with @hono pointed at the root's dev-only 1.x pair (root package.json "//").
    const oldModules = join(old, "packages/daemon/node_modules");
    mkdirSync(join(oldModules, "@hono"), { recursive: true });
    for (const entry of readdirSync(join(DAEMON_PACKAGE, "node_modules"))) {
      if (entry !== "@hono") symlinkSync(join(DAEMON_PACKAGE, "node_modules", entry), join(oldModules, entry));
    }
    for (const name of ["node-server", "node-ws"]) symlinkSync(join(REPO, "node_modules/@hono", name), join(oldModules, "@hono", name));
    oldPackage = join(old, "packages/daemon");
    expect(readFileSync(join(oldPackage, "src/server.ts"), "utf8")).not.toContain("messaging");
  });
  afterEach(() => { for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL"); children = []; });
  afterAll(() => core.stop());

  /** One daemon's folder: its database, its OPENRIG_HOME, its port. The port is the OS's choice of a free loopback port (release 4's
   *  combined suite: a port from a fixed `22100 + pid % 500` range was already taken, and the restarted daemon died on EADDRINUSE). */
  function host(tag: string, qport: number) {
    const dir = mkdtempSync(join(core.root, `${tag}-`));
    const home = join(dir, "home"); mkdirSync(home);
    // workspaces-lxf5: every daemon holds its terminal token and asks loopback writes for it. The token is made here, before any daemon
    // starts, so a peer's hosts.yaml can name it as bearer_file and the curl client can send it from a 0600 header file (never argv).
    // An old build (OLD_BUILD) has no write gate and ignores both.
    const tokenFile = join(home, "terminal-token");
    const authHeader = join(dir, "auth.header");
    writeFileSync(authHeader, `authorization: Bearer ${readOrCreateTerminalToken(home)}\n`, { mode: 0o600 });
    for (const f of ["seat.log", "hop.log"]) writeFileSync(join(dir, f), "");
    const db = join(dir, "d.sqlite");
    const h = createDb(db); migrate(h, ALL_MIGRATIONS); h.close();
    const withDb = <T,>(fn: (c: ReturnType<typeof createDb>) => T): T => { const c = createDb(db); try { return fn(c); } finally { c.close(); } };
    return { dir, home, db, qport, withDb, tokenFile, authHeader, name: tag === "near" ? NEAR_HOST : FAR_HOST,
      read: (id: string) => withDb((c) => c.prepare("SELECT * FROM outbox_entries WHERE outbox_id = ?").get(id) as Record<string, unknown> | undefined),
      count: () => withDb((c) => (c.prepare("SELECT count(*) AS n FROM outbox_entries").get() as { n: number }).n),
      lines: (f: string) => readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean),
      registry: (entries: Array<{ id: string; url: string; bearerFile: string }>) => writeFileSync(join(home, "hosts.yaml"), `hosts:\n${entries.map((e) => `  - id: ${e.id}\n    transport: http\n    url: ${e.url}\n    bearer_file: ${e.bearerFile}\n`).join("")}`),
    };
  }
  type Host = ReturnType<typeof host>;

  function daemon(h: Host, opts: { build?: string } = {}): ChildProcess {
    const cwd = opts.build ?? DAEMON_PACKAGE;
    const err: string[] = [];
    const child = spawn(process.execPath, ["--import", "tsx", join(cwd, CHILD)], { cwd, stdio: ["ignore", "ignore", "pipe"], env: {
      ...core.env, PATH: `${dirname(HC)}:/usr/bin:/bin`, TMPDIR: join(core.root, "h"), OPENRIG_HOME: h.home, MPD_DB: h.db, MPD_DIR: h.dir,
      CODEX_HOME: join(core.root, "h", "codex"), DELIVERY_PORT: String(h.qport), OPENRIG_ACTIVITY_HOOK_TOKEN: TOKEN, OPENRIG_HOST_NAME: h.name,
      // The env is built, not inherited, so VITEST is not set and createDaemon would try to boot a kernel rig; this test needs none.
      OPENRIG_NO_KERNEL: "1",
    } });
    child.stderr?.on("data", (b: Buffer) => { err.push(b.toString()); if (err.length > 40) err.shift(); writeFileSync(join(h.dir, "stderr.log"), err.join("")); });
    child.on("exit", (code) => { if (code) writeFileSync(join(h.dir, "child-failed"), err.join("")); });
    children.push(child);
    return child;
  }
  const failed = (h: Host) => { if (existsSync(join(h.dir, "child-failed"))) throw new Error(`daemon died: ${readFileSync(join(h.dir, "child-failed"), "utf8").slice(0, 900)}`); };
  const booted = async (h: Host) => {
    const before = h.lines("hop.log").filter((l) => l === "booted").length;
    return async () => { await until(() => { failed(h); return h.lines("hop.log").filter((l) => l === "booted").length; }, (n) => n > before, `${h.name} boot`, 60_000); };
  };
  const start = async (h: Host, opts: { build?: string } = {}) => {
    const up = await booted(h); const child = daemon(h, opts); await up();
    // No kernel rig is attempted: a test daemon that tried to boot one would, with a runtime signed in, start real agents.
    const stderr = existsSync(join(h.dir, "stderr.log")) ? readFileSync(join(h.dir, "stderr.log"), "utf8") : "";
    expect(stderr).not.toMatch(/Kernel rig/);
    return child;
  };
  const kill = async (c: ChildProcess) => { expect(c.exitCode).toBeNull(); c.kill("SIGKILL"); await new Promise((r) => c.once("exit", r)); };
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const http = (h: Host, path: string, body?: unknown, sender?: string) => {
    const bodyFile = join(h.dir, "req.json");
    if (body !== undefined) writeFileSync(bodyFile, JSON.stringify(body));
    const out = spawnSync("/usr/bin/curl", ["-s", "-w", "\n%{http_code}", "-H", `@${h.authHeader}`, ...(body === undefined ? [] : ["-X", "POST", "-H", "content-type: application/json", ...(sender ? ["-H", `x-openrig-session: ${sender}`] : []), "--data-binary", `@${bodyFile}`]), `http://127.0.0.1:${h.qport}${path}`], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout;
    const at = out.lastIndexOf("\n");
    const text = out.slice(0, at);
    let json: Record<string, unknown> = {};
    try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* a 404 from an old build is text */ }
    return { status: Number(out.slice(at + 1)), text, json };
  };
  /** The real CLI, as a seat on the near host runs it. */
  const rigSend = (near: Host, seat: string, text: string, sender: string, extra: string[] = []) => {
    const run = spawnSync(process.execPath, ["--import", "tsx", CLI, "send", seat, text, "--host", "sparky", ...extra], { cwd: DAEMON_PACKAGE, encoding: "utf8", env: {
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: join(core.root, "h"), OPENRIG_HOME: near.home, TMPDIR: join(core.root, "h"), OPENRIG_URL: `http://127.0.0.1:${near.qport}`, OPENRIG_SESSION_NAME: sender,
    } });
    return { status: run.status, out: `${run.stdout}${run.stderr}` };
  };

  /** A rig with one stub Codex seat on the far host. */
  function seat(far: Host) {
    const id = ++serial; const name = `cx${id}@xr${id}`;
    const nodeId = far.withDb((c) => {
      const rigs = new RigRepository(new SqliteRigRepositoryRecords(c)); const rig = rigs.createRig(`xr${id}`);
      const node = rigs.addNode(rig.id, mintLogicalId(`cx${id}`), { role: "worker", runtime: "codex" });
      const sessions = new SessionRegistry(c, new SqliteSessionRecords(c));
      forceSessionStatus(sessions, sessions.registerSession(node.id, mintSessionName(name)).id, "running");
      sessions.updateBinding(node.id, { attachmentType: "hc", tmuxSession: name });
      return node.id;
    });
    const gateDir = join(seatGateRoot(far.home), seatGateFolder(name));
    const address = hcTerminalName(name);
    const launch = async () => {
      const env = [`OPENRIG_SESSION_NAME=${name}`, "OPENRIG_RUNTIME=codex", `OPENRIG_HOME=${far.home}`, `OPENRIG_NODE_ID=${nodeId}`, `OPENRIG_URL=http://127.0.0.1:${far.qport}`, `OPENRIG_ACTIVITY_HOOK_TOKEN=${TOKEN}`];
      const launcher = join(far.dir, "openrig-tmux-send-stub");
      writeFileSync(launcher, `/usr/bin/python3 -I ${CODEX_SEAT} "$@"\n:\n`);
      const terminal = await core.client.call<{ address: string }>("terminal.run", { argv: ["/usr/bin/env", ...env, "/bin/sh", launcher, far.dir, RELAY, process.execPath, "codex"], name: address, labels: { "openrig.seat": name }, no_parent: true, no_notify: true, outlive_parent: true, cwd: far.dir });
      far.withDb((c) => new SessionRegistry(c, new SqliteSessionRecords(c)).updateBinding(nodeId, { attachmentType: "hc", tmuxSession: name, terminalAddress: terminal.address }));
      await until(async () => (await core.client.call<{ text: string }>("terminal.read", { terminal: address })).text, (t) => t.includes("Ask Codex"), "first paint");
      await until(() => existsSync(join(gateDir, "gate.json")), Boolean, "the relay's declaration");
    };
    return { name, nodeId, launch };
  }
  const agentCopies = (far: Host, id: string) => far.lines("seat.log").filter((l) => l.startsWith(`agent ${id} `));
  const state = (h: Host, id: string, want: string, ms = 30_000) => until(() => { failed(h); return h.read(id); }, (r) => r?.message_state === want, `${h.name} ${id} ${want}`, ms);
  const sender = (near: Host) => { const lead = `lead${++serial}@lead${serial}`; near.withDb((c) => { const rigs = new RigRepository(new SqliteRigRepositoryRecords(c)); const [member, rig] = lead.split("@") as [string, string]; rigs.addNode(rigs.createRig(rig).id, mintLogicalId(member), { role: "worker", runtime: "terminal" }); }); return lead; };
  async function pair() {
    // workspaces-tg3o: ports outside the kernel range, which the daemons bind a moment later (one from the kernel range was taken by another process listening on 0: EADDRINUSE)
    const near = host("near", await claimTestPort({ probe: probeStablePort })); const far = host("far", await claimTestPort({ probe: probeStablePort }));
    near.registry([{ id: "sparky", url: `http://127.0.0.1:${far.qport}`, bearerFile: far.tokenFile }]);
    far.registry([{ id: "laptop", url: `http://127.0.0.1:${near.qport}`, bearerFile: near.tokenFile }]);
    return { near, far };
  }
  const nearId = (near: Host) => String(http(near, "/healthz").json["selfHostId"]);

  it("c6pp: a new relay admission captures the receiver node", async () => {
    const { near, far } = await pair();
    const s = seat(far); const lead = sender(near);
    await start(far); await start(near); await s.launch();
    const bound = http(far, `/api/messages/accept-bound?seat=${encodeURIComponent(s.name)}`);
    expect(bound.status).toBe(200);
    expect(bound.json).toMatchObject({ seat: s.name, nodeId: s.nodeId });
    const result = http(near, "/api/messages/send-far", { host: "sparky", session: s.name, text: "new relay", deliveryId: "c6pp-new", waitMs: 0 }, lead);
    expect(result.status).toBe(200);
    expect(near.read("c6pp-new")).toMatchObject({ target_node_id: s.nodeId, target_node_recorded: 1 });
    await state(near, "c6pp-new", "received", 30_000);
  }, 120_000 * MAX_LOAD_SCALE);

  it("c6pp: a legacy node-less head cannot block a newer bound send forever", async () => {
    const { near, far } = await pair();
    const s = seat(far); const lead = sender(near);
    near.withDb((db) => new MessageStore(db, new DeliveryAttributionLedger()).accept({ id: messageId("c6pp-legacy"), seat: farSeatName("sparky", s.name), sender: lead, body: "legacy relay", messageClass: "content" }, targetNode.unrecorded("pre-binding row")));
    await start(far); await start(near); await s.launch();
    const result = http(near, "/api/messages/send-far", { host: "sparky", session: s.name, text: "new relay", deliveryId: "c6pp-behind", waitMs: 0 }, lead);
    expect(result.status).toBe(200);
    expect(near.read("c6pp-behind")).toMatchObject({ target_node_id: s.nodeId, target_node_recorded: 1 });
    await state(near, "c6pp-behind", "received", 20_000);
    expect(near.read("c6pp-legacy")).toMatchObject({ message_state: "undeliverable", ack_evidence: "far_unbound" });
    const outbox = http(near, `/api/queue/outbox/list?senderSession=${encodeURIComponent(lead)}`);
    expect(outbox.status).toBe(200);
    expect(outbox.text).toContain("The original remote node was not recorded; delivery could not be confirmed.");
    expect(http(near, "/api/health").text).toContain("The original remote node was not recorded; delivery could not be confirmed.");
  }, 120_000 * MAX_LOAD_SCALE);

  it("new to new: the CLI posts to its own daemon, the far pump carries it to the seat once, and a resend under the id is free", async () => {
    const { near, far } = await pair();
    const s = seat(far); const lead = sender(near);
    await start(far); await start(near);
    await s.launch();
    expect(http(far, "/healthz").json["messaging"]).toBe(1);
    const run = rigSend(near, s.name, "across", lead, ["--id", "job-1"]);
    expect(run.out).toMatch(/Held by sparky \(job-1\)|Delivered to .* on sparky \(job-1\)/);
    expect(run.out).not.toContain("Sent to");
    expect(run.status).toBe(0);
    const farId = crossHostMessageId(nearId(near), "job-1");
    await state(far, farId, "received");
    await state(near, "job-1", "received");
    expect(near.read("job-1")).toMatchObject({ ack_evidence: "far_received", sender_session: lead });
    expect(far.read(farId)).toMatchObject({ destination_session: s.name, sender_session: `${lead}@${nearId(near)}`, ack_evidence: "gate_seen" });
    await until(() => agentCopies(far, farId), (l) => l.length > 0, "the agent's copy");
    const again = rigSend(near, s.name, "across", lead, ["--id", "job-1"]);
    expect(again.out).toContain("Delivered to");
    await wait(800);
    expect(agentCopies(far, farId).length).toBe(1);
    expect(far.count()).toBe(1);
  }, 120_000 * MAX_LOAD_SCALE);

  it("new to new: a repeated far accept after the seat took it adds no row and no copy, and a changed body is refused", async () => {
    const { near, far } = await pair();
    const s = seat(far); const lead = sender(near);
    await start(far); await start(near);
    await s.launch();
    const send = { id: "m1", seat: s.name, body: "the text", class: "content", origin: { host: "laptop", sender: `${lead}@laptop` }, targetNodeId: s.nodeId };
    const farId = crossHostMessageId("laptop", "m1");
    expect(http(far, "/api/messages/accept-bound", send).status).toBe(200);
    await state(far, farId, "received");
    expect(http(far, "/api/messages/accept-bound", send).status).toBe(200);
    const conflict = http(far, "/api/messages/accept-bound", { ...send, body: "another" });
    expect(conflict.status).toBe(409);
    expect(conflict.json["code"]).toBe("delivery_identity_conflict");
    await wait(800);
    expect(agentCopies(far, farId).length).toBe(1);
    expect(far.count()).toBe(1);
  }, 120_000 * MAX_LOAD_SCALE);

  it("the sender's daemon killed after the far commit: on boot the row reads the far row, and the seat has one copy", async () => {
    const { near, far } = await pair();
    const s = seat(far); const lead = sender(near);
    await start(far); const nearChild = await start(near);
    await s.launch();
    const id = nearId(near);
    const farId = crossHostMessageId(id, "m2");
    expect(http(near, "/api/messages/send-far", { host: "sparky", session: s.name, text: "survives", deliveryId: "m2", waitMs: 0 }, lead).json).toMatchObject({ messageId: "m2" });
    await until(() => far.read(farId), Boolean, "the far commit");
    await kill(nearChild);
    await start(near);
    await state(near, "m2", "received");
    await state(far, farId, "received");
    await wait(500);
    expect(agentCopies(far, farId).length).toBe(1);
  }, 120_000 * MAX_LOAD_SCALE);

  it("the far daemon down: admission fails, and an explicit retry after recovery delivers once", async () => {
    const { near, far } = await pair();
    const s = seat(far); const lead = sender(near);
    const farChild = await start(far); await start(near);
    await s.launch();
    expect(rigSend(near, s.name, "warm", lead, ["--id", "warm"]).out).toMatch(/Held by sparky|Delivered to/);  // capability read while it answered
    await kill(farChild);
    const run = rigSend(near, s.name, "while down", lead, ["--id", "m3"]);
    expect(run.status).not.toBe(0);
    expect(run.out).toContain("sparky");
    expect(run.out).toContain("not accepted");
    expect(near.read("m3")).toBeUndefined();
    await start(far);
    expect(rigSend(near, s.name, "while down", lead, ["--id", "m3"]).status).toBe(0);
    await state(near, "m3", "received", 60_000);
    const farId = crossHostMessageId(nearId(near), "m3");
    await state(far, farId, "received");
    await wait(500);
    expect(agentCopies(far, farId).length).toBe(1);
  }, 180_000 * MAX_LOAD_SCALE);

  it("new to old: the sender is told, nothing is held here, and today's path reaches the far seat", async () => {
    const { near, far } = await pair();
    const s = seat(far); const lead = sender(near);
    await start(far, { build: oldPackage }); await start(near);
    await s.launch();
    expect(http(far, "/healthz").json).not.toHaveProperty("messaging");
    expect(http(far, "/api/messages/takes?seat=x").status).toBe(404);
    const run = rigSend(near, s.name, "to the old build", lead, ["--id", "m4"]);
    expect(run.out).toContain("at most once");
    expect(run.out).toContain("far_unbound");
    expect(run.status).toBe(0);
    expect(near.count()).toBe(0);
    await until(() => far.read("m4"), Boolean, "today's row at the far end");
    expect(far.read("m4")).toMatchObject({ destination_session: s.name });
    await until(() => agentCopies(far, "m4"), (l) => l.length > 0, "the agent's copy");
  }, 120_000 * MAX_LOAD_SCALE);

  it("a new CLI on an old local daemon: nothing is held here, and today's path reaches the far seat once", async () => {
    const { near, far } = await pair();
    const s = seat(far); const lead = sender(near);
    await start(far); await start(near, { build: oldPackage });
    await s.launch();
    expect(http(near, "/healthz").json).not.toHaveProperty("messaging");
    const run = rigSend(near, s.name, "from beside an old daemon", lead, ["--id", "m8"]);
    expect(run.out).not.toContain("may hold");
    expect(run.status).toBe(0);
    expect(near.count()).toBe(0);
    await state(far, "m8", "received");
    expect(agentCopies(far, "m8").length).toBe(1);
  }, 120_000 * MAX_LOAD_SCALE);

  it("old to new: an old CLI's POST to /api/transport/send still lands, row first, on the far pump", async () => {
    const { far } = await pair();
    const s = seat(far);
    await start(far);
    await s.launch();
    const res = http(far, "/api/transport/send", { session: s.name, text: "from an old cli", deliveryId: "m5" }, "lead@old");
    expect(res.status).toBe(200);
    expect(res.json["reason"]).toBe("handed_to_pump");
    await state(far, "m5", "received");
    expect(agentCopies(far, "m5").length).toBe(1);
  }, 120_000 * MAX_LOAD_SCALE);

  it("the far daemon goes old mid-flight: the row is held and resumes on return, with no accept lost and no double", async () => {
    const { near, far } = await pair();
    const s = seat(far); const lead = sender(near);
    const newFar = await start(far); await start(near);
    await s.launch();
    expect(rigSend(near, s.name, "warm", lead, ["--id", "warm"]).out).toMatch(/Held by sparky|Delivered to/);
    await kill(newFar);
    const oldFar = await start(far, { build: oldPackage });
    expect(http(far, "/healthz").json).not.toHaveProperty("messaging");
    // Represent a row whose node was captured while the receiver was new, then persisted before the downgrade.
    near.withDb((db) => new MessageStore(db, new DeliveryAttributionLedger()).accept({ id: messageId("m6"), seat: farSeatName("sparky", s.name), sender: lead, body: "mid flight", messageClass: "content" }, targetNode.node(s.nodeId)));
    expect(near.read("m6")?.target_node_id).toBe(s.nodeId);
    await until(() => near.read("m6"), (r) => r?.message_pause_reason === "gate_unavailable" || r?.message_last_refusal !== null, "held", 45_000);
    expect(near.read("m6")?.message_state).not.toBe("received");
    await kill(oldFar);
    await start(far);
    await state(near, "m6", "received", 60_000);
    const farId = crossHostMessageId(nearId(near), "m6");
    await state(far, farId, "received");
    await wait(500);
    expect(agentCopies(far, farId).length).toBe(1);
  }, 240_000);

  // workspaces-o9o.16: the far end names the sending host by its own registry, and its reply line is a command that works there, or says none does.
  it("a shell's send shows the far seat which host it came from, and that no rig address answers a shell", async () => {
    const { near, far } = await pair();
    const s = seat(far);
    await start(far); await start(near);
    await s.launch();
    far.registry([{ id: "laptop", url: `http://127.0.0.1:${near.qport}`, bearerFile: near.tokenFile }]);
    const unnamed = rigSend(near, s.name, "from a shell", "", ["--id", "o9o16-shell-1"]);
    expect(unnamed.status).toBe(0);
    const id = nearId(near);
    await state(far, crossHostMessageId(id, "o9o16-shell-1"), "received");
    const before = String(far.read(crossHostMessageId(id, "o9o16-shell-1"))?.body).split("\n");
    expect([before[0], before[before.length - 1]]).toEqual([`From: a shell on ${id}`, `↩ No reply path: a shell on ${id} is not a seat; no rig address answers it`]);
    // The far host learns the near host's id; the next arrival names it, read from the registry as it is now, with no restart.
    writeFileSync(join(far.home, "hosts.yaml"), `hosts:\n  - id: laptop\n    transport: http\n    url: http://127.0.0.1:${near.qport}\n    hostId: ${id}\n    bearer_file: ${near.tokenFile}\n`);
    expect(rigSend(near, s.name, "from a shell again", "", ["--id", "o9o16-shell-2"]).status).toBe(0);
    await state(far, crossHostMessageId(id, "o9o16-shell-2"), "received");
    const after = String(far.read(crossHostMessageId(id, "o9o16-shell-2"))?.body).split("\n");
    expect([after[0], after[after.length - 1]]).toEqual(["From: a shell on laptop", "↩ No reply path: a shell on laptop is not a seat; no rig address answers it"]);
    expect(after.join("\n")).not.toContain("<unknown sender>");
  }, 120_000 * MAX_LOAD_SCALE);

  // workspaces-o9o.34: the ssh transport runs `rig send` again ON the far host. A shell sender (no seat) used to be labelled there with the FAR
  // host's operator name. Here `ssh` is a stand-in on PATH that runs the remote command line as ssh would: a fresh environment (nothing of the
  // near shell's), the far host's settings, and `rig` resolving to the real CLI against the far daemon.
  it("a shell's send over ssh names the near host's operator and host, never the far host's operator", async () => {
    const { near, far } = await pair();
    const s = seat(far);
    await start(far); await start(near);
    await s.launch();
    const bin = join(near.dir, "ssh-bin"); mkdirSync(bin);
    const farBin = join(far.dir, "rig-bin"); mkdirSync(farBin);
    writeFileSync(join(farBin, "rig"), `#!/bin/sh\ncd ${DAEMON_PACKAGE} && exec ${process.execPath} --import tsx ${CLI} "$@"\n`, { mode: 0o755 });
    writeFileSync(join(bin, "ssh"), [
      "#!/bin/sh",
      'for last; do :; done',
      `exec /usr/bin/env -i PATH=${farBin}:${dirname(process.execPath)}:/usr/bin:/bin HOME=${join(core.root, "h")} TMPDIR=${join(core.root, "h")} OPENRIG_HOME=${far.home} OPENRIG_URL=http://127.0.0.1:${far.qport} OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME=far-operator /bin/sh -c "$last"`,
      "",
    ].join("\n"), { mode: 0o755 });
    writeFileSync(join(near.home, "hosts.yaml"), "hosts:\n  - id: sparky\n    transport: ssh\n    target: far-box\n");
    const run = spawnSync(process.execPath, ["--import", "tsx", CLI, "send", s.name, "from a shell over ssh", "--host", "sparky", "--id", "o9o34-ssh-1"], { cwd: DAEMON_PACKAGE, encoding: "utf8", env: {
      PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: join(core.root, "h"), OPENRIG_HOME: near.home, TMPDIR: join(core.root, "h"), OPENRIG_URL: `http://127.0.0.1:${near.qport}`,
      OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME: "near-operator",
      // The CLI reads this host's own id from the daemon's database, as on a real host where they share OPENRIG_HOME's db.
      OPENRIG_DB: near.db,
    } });
    expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
    const id = nearId(near);
    await state(far, "o9o34-ssh-1", "received");
    const lines = String(far.read("o9o34-ssh-1")?.body).split("\n");
    expect([lines[0], lines[lines.length - 1]]).toEqual([
      `From: near-operator (a shell on ${id})`,
      `↩ No reply path: near-operator is a shell on ${id}, not a seat; no rig address answers it`,
    ]);
    expect(lines.join("\n")).not.toContain("far-operator");
  }, 120_000 * MAX_LOAD_SCALE);

  it("a seat's send: the far seat's reply line names the sender by the far registry, and that command delivers the answer to it", async () => {
    const { near, far } = await pair();
    const s = seat(far); const back = seat(near); const lead = back.name;
    await start(far); await start(near);
    await s.launch(); await back.launch();
    const id = nearId(near);
    writeFileSync(join(far.home, "hosts.yaml"), `hosts:\n  - id: laptop\n    transport: http\n    url: http://127.0.0.1:${near.qport}\n    hostId: ${id}\n    bearer_file: ${near.tokenFile}\n`);
    expect(rigSend(near, s.name, "from a seat", lead, ["--id", "o9o16-seat-1"]).status).toBe(0);
    const farId = crossHostMessageId(id, "o9o16-seat-1");
    await state(far, farId, "received");
    const lines = String(far.read(farId)?.body).split("\n");
    expect([lines[0], lines[lines.length - 1]]).toEqual([`From: ${lead}@laptop`, `↩ Reply: rig send ${lead}@laptop '...'`]);
    // Run the reply line, as the far seat would: the CLI on the far host resolves the address to the near host and takes it there.
    const reply = spawnSync(process.execPath, ["--import", "tsx", CLI, "send", `${lead}@laptop`, "the answer", "--id", "o9o16-reply"], { cwd: DAEMON_PACKAGE, encoding: "utf8", env: {
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: join(core.root, "h"), OPENRIG_HOME: far.home, TMPDIR: join(core.root, "h"), OPENRIG_URL: `http://127.0.0.1:${far.qport}`, OPENRIG_SESSION_NAME: s.name,
    } });
    const out = `${reply.stdout}${reply.stderr}`;
    expect(out).toMatch(/Held by laptop \(o9o16-reply\)|Delivered to .* on laptop \(o9o16-reply\)/);
    expect(reply.status).toBe(0);
    const answer = crossHostMessageId(String(http(far, "/healthz").json["selfHostId"]), "o9o16-reply");
    await state(near, answer, "received");
    await until(() => agentCopies(near, answer), (l) => l.length > 0, "the sender's copy of the answer");
  }, 120_000 * MAX_LOAD_SCALE);

  it("decision 36: undeliverable at the far end ends the sender's row, and its own daemon tells it, once", async () => {
    const { near, far } = await pair();
    const s = seat(far); const lead = sender(near);
    await start(near);
    const id = nearId(near);
    const farId = crossHostMessageId(id, "m7");
    near.withDb((c) => { new MessageStore(c, new DeliveryAttributionLedger()).accept({ id: messageId("m7"), seat: farSeatName("sparky", s.name), sender: lead, body: "never arrives", messageClass: "content", firstAttemptAtMs: Date.now() + 60_000 }, targetNodeAtAdmission(testOutboxPorts(c).seatDirectory, farSeatName("sparky", s.name))); });
    far.withDb((c) => {
      new MessageStore(c, new DeliveryAttributionLedger()).accept({ id: messageId(farId), seat: s.name, sender: `${lead}@laptop`, body: "never arrives", messageClass: "content" }, targetNodeAtAdmission(testOutboxPorts(c).seatDirectory, s.name));
      c.prepare("UPDATE rigs SET archived_at = datetime('now')").run();
    });
    await start(far);
    await state(far, farId, "undeliverable");
    await state(near, "m7", "undeliverable", 30_000);
    const items = near.withDb((c) => c.prepare("SELECT destination_session AS d, body FROM queue_items").all() as Array<{ d: string; body: string }>);
    expect(items.length).toBe(1);
    expect(items[0]!.d).toBe(lead);
    expect(items[0]!.body).toContain("never arrives");
    expect(far.read(farId)?.ack_detail).toBe(`origin-polls:laptop`);
    expect(near.read("m7")?.ack_detail).toMatch(/^qitem-returned-/);
  }, 120_000 * MAX_LOAD_SCALE);
});
