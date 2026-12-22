// Shared real-daemon harness for the combined delivery-review real suites.
// Each sibling `delivery-review*.real.test.ts` owns its own PrivateCore so Vitest workers run them in parallel
// without sharing global `TestRunner.getCurrentTest()` state across concurrent `waitBound()` calls.
import { targetNode } from "../../src/domain/seat-messaging/target-node.js";
import { afterAll, afterEach, beforeAll, expect } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hcTerminalName } from "../../src/adapters/hc-seat.js";
import { seatGateFolder, seatGateRoot } from "../../src/adapters/hook-seen-store.js";
import { createDb } from "../../src/db/connection.js";
import { migrate } from "../../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../src/db/all-migrations.js";
import { MessageStore } from "../../src/adapters/sqlite-outbox-entries.js";
import { RigRepository } from "../../src/domain/rig-repository.js";
import { SessionRegistry } from "../../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../../src/adapters/sqlite-session-records.js";
import { messageId } from "../../src/domain/seat-messaging/ports.js";
import { HC, PrivateCore, until } from "../hc-private-core.js";
import { HC_SOCKET_PATH_LIMIT, hcCountedSocketBytes } from "./hc-scratch.js";
import { claimTestPortSync } from "./test-ports.js";
import { logicalId as mintLogicalId } from "../../src/domain/logical-id.js";
import { forceSessionStatus } from "./force-session-status.js";
import { sessionName as mintSessionName } from "../../src/domain/session-name.js";
import { SqliteRigRepositoryRecords } from "../../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./test-seat-binding.js";
import type { NodeId, RigId } from "../../src/domain/types.js";
const HELPERS_DIR = dirname(fileURLToPath(import.meta.url));
export const TEST_DIR: string = resolve(HELPERS_DIR, "..");
export const DAEMON_DIR: string = resolve(TEST_DIR, "..");
export const CHILD: string = resolve(HELPERS_DIR, "delivery-daemon.ts");
export const SEATPY: string = resolve(HELPERS_DIR, "delivery_seat.py");
export const RELAY: string = resolve(DAEMON_DIR, "assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs");
export const SHIM: string = resolve(HELPERS_DIR, "delivery-relay-delay.cjs");
export const PAUSE_SHIM: string = resolve(HELPERS_DIR, "delivery-relay-pause.cjs");
/** The relay as OF-229 shipped it (d05bcda2), byte for byte: gate version 2, which does not read a resend's label.
 *  Stored as non-JS fixture data so ESLint never rewrites its frozen historical bytes; fixture() copies it to a temp .cjs before launch. */
export const RELAY_OF229: string = resolve(HELPERS_DIR, "relay-of229.fixture");
export const RUNNER: string = resolve(DAEMON_DIR, "src/adapters/pi-runner.ts");
export const TOKEN = "delivery-token";

let serial = 0;

/** A port the OS says is free, claimed for this test process (workspaces-o9o.81): another test process probing at the same moment could be
 *  handed the same number before this file's daemon binds it, as two copies of this file once were. */
const freePort = (): number => claimTestPortSync();

/** One seat under test: its files, store, address and the reads and writes a row drives it with. */
export interface DeliveryReviewFixture {
  dir: string;
  db: string;
  name: string;
  lead: string;
  seen: string;
  gateDir: string;
  address: string;
  qport: number;
  rigId: RigId;
  nodeId: NodeId;
  launch: (ackDelay?: number | null) => Promise<void>;
  bindTerminal: (terminalAddress: string) => void;
  withDb: <T>(fn: (c: ReturnType<typeof createDb>) => T) => T;
  log: () => string[];
  hop: () => string[];
  flag: (f: string, text?: string) => void;
  read: (key: string) => Record<string, unknown>;
  tryRead: (key: string) => Record<string, unknown> | undefined;
  accept: (key: string, body?: string, extra?: { sender?: string; occupantGeneration?: string }) => void;
}

export interface DeliveryReviewHarness {
  core: PrivateCore;
  HOME: string;
  readonly CODEX_SEAT: string;
  readonly CLAUDE_SEAT: string;
  fixture: (flags?: string[], runtime?: string, relay?: string) => DeliveryReviewFixture;
  daemon: (s: DeliveryReviewFixture, crash?: string, env?: NodeJS.ProcessEnv) => ChildProcess;
  failed: (s: DeliveryReviewFixture) => void;
  hopSaw: (s: DeliveryReviewFixture, line: string, ms?: number) => Promise<void>;
  healthSays: (s: DeliveryReviewFixture, ...words: string[]) => Promise<void>;
  state: (s: DeliveryReviewFixture, id: string, want: string, ms?: number) => Promise<Record<string, unknown> | undefined>;
  agent: (s: DeliveryReviewFixture, id: string) => string[];
  wait: (ms: number) => Promise<unknown>;
  screen: (s: DeliveryReviewFixture) => Promise<string>;
  queueItems: (s: DeliveryReviewFixture) => { d: string; body: string }[];
  http: (s: DeliveryReviewFixture, path: string, body?: unknown, as?: string | null) => { status: number; text: string };
  withEndpoint: (s: DeliveryReviewFixture) => Promise<void>;
  recordSeen: (s: DeliveryReviewFixture, id: string, nonce: string, extra: Record<string, unknown>) => void;
  deadPid: () => number;
  userRecord: (text: string) => string;
}

export function createDeliveryReviewHarness(tag: string): DeliveryReviewHarness {
  const core = new PrivateCore(tag);
  let children: ChildProcess[] = [];
  let fixtureDbs: ReturnType<typeof createDb>[] = [];
  const HOME = join(core.root, "h", "openrig");


  // The stub goes by the agent's name: the hop looks for the agent in the terminal, as it must on a real seat.
  let codexSeat = "";
  let claudeSeat = "";

  beforeAll(() => {
    codexSeat = join(core.root, "codex-seat.py");
    claudeSeat = join(core.root, "claude-seat.py");
    copyFileSync(SEATPY, codexSeat);
    copyFileSync(SEATPY, claudeSeat);
    // The hc socket rule (helpers/hc-scratch.ts): hc counts the socket plus HC_SOCKET_PATH_RESERVE against HC_SOCKET_PATH_LIMIT (OF-289 N3).
    expect(hcCountedSocketBytes(core.socketPath)).toBeLessThanOrEqual(HC_SOCKET_PATH_LIMIT);
    expect(core.socketPath.startsWith(`${core.root}/`)).toBe(true);
    expect(Object.keys(core.env).filter((k) => k.startsWith("HC_") && k !== "HC_SESSION")).toEqual([]);
    core.start();
  });

  afterEach(() => {
    for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
    children = [];
    for (const db of fixtureDbs) db.close();
    fixtureDbs = [];
  });

  afterAll(() => { core.stop(); });

  function fixture(flags: string[] = [], runtime = "codex", relay = RELAY): DeliveryReviewFixture {
    const dir = mkdtempSync(join(core.root, "w-"));
    for (const f of flags) writeFileSync(join(dir, f), "");
    writeFileSync(join(dir, "seat.log"), "");
    writeFileSync(join(dir, "hop.log"), "");
    const id = ++serial;
    const name = `cx${String(id)}@dr${String(id)}`;
    const db = join(dir, "d.sqlite");
    const h = createDb(db);
    migrate(h, ALL_MIGRATIONS);
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(h));
    const rig = rigs.createRig(`dr${String(id)}`);
    const node = rigs.addNode(rig.id, mintLogicalId(`cx${String(id)}`), { role: "worker", runtime });
    const leadRig = rigs.createRig(`lead${String(id)}`);
    rigs.addNode(leadRig.id, mintLogicalId("lead"), { role: "worker", runtime: "terminal" });
    const sessions = new SessionRegistry(new SqliteSessionRecords(h));
    forceSessionStatus(sessions, sessions.registerSession(node.id, mintSessionName(name)).id, "running");
    seedSeatBinding(sessions, node.id, { attachmentType: "hc", tmuxSession: name });
    // workspaces-94097: keep one WAL connection per fixture with a generous busy_timeout instead of
    // reopening createDb(db) (and running PRAGMA journal_mode = WAL, which takes a write lock) on every poll.
    h.pragma("busy_timeout = 30000");
    fixtureDbs.push(h);
    const lead = `lead@lead${String(id)}`;
    const gateDir = join(seatGateRoot(HOME), seatGateFolder(name));
    const seen = join(gateDir, "seen");
    const address = hcTerminalName(name);
    const qport = freePort();
    const bindTerminal = (terminalAddress: string) => {
      seedSeatBinding(new SessionRegistry(new SqliteSessionRecords(h)), node.id, { attachmentType: "hc", tmuxSession: name, terminalAddress });
    };
    const launch = async (ackDelay: number | null = null) => {
      const env = [...(ackDelay !== null ? [`NODE_OPTIONS=--require ${SHIM}`, `DELIVERY_ACK_DELAY_MS=${String(ackDelay)}`, `DELIVERY_ACK_LOG=${join(dir, "ack.log")}`] : []),
        `OPENRIG_SESSION_NAME=${name}`, `OPENRIG_RUNTIME=${runtime}`, `OPENRIG_HOME=${HOME}`, `OPENRIG_NODE_ID=${node.id}`, `OPENRIG_URL=http://127.0.0.1:${String(qport)}`, `OPENRIG_ACTIVITY_HOOK_TOKEN=${TOKEN}`];
      const launcher = join(dir, "openrig-tmux-send-stub");  // a real Codex seat's foreground: our launch script, with the agent its child
      writeFileSync(launcher, `/usr/bin/python3 -I ${runtime === "codex" ? codexSeat : claudeSeat} "$@"\n:\n`);
      const relayPath = relay.endsWith(".cjs") ? relay : join(dir, "relay.cjs");
      if (relayPath !== relay) copyFileSync(relay, relayPath);
      const terminal = await core.client.call<{ address: string }>("terminal.run", { argv: ["/usr/bin/env", ...env, "/bin/sh", launcher, dir, relayPath, process.execPath, runtime], name: address, labels: { "openrig.seat": name }, no_parent: true, no_notify: true, outlive_parent: true, cwd: dir });
      bindTerminal(terminal.address);
      await until(async () => (await core.client.call<{ text: string }>("terminal.read", { terminal: address })).text, (t) => t.includes(flags.includes("no-composer") ? "Select a model" : runtime === "codex" ? "Ask Codex" : "❯"), "first paint");
      await until(() => existsSync(join(gateDir, "gate.json")), Boolean, "the relay's declaration");
    };
    const lines = (f: string) => readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean);
    const withDb = <T,>(fn: (c: ReturnType<typeof createDb>) => T): T => fn(h);
    return {
      dir, db, name, lead, seen, gateDir, address, qport, rigId: rig.id, nodeId: node.id, launch, bindTerminal, withDb,
      log: () => lines("seat.log"),
      hop: () => lines("hop.log"),
      flag: (f: string, text = "") => { writeFileSync(join(dir, f), text); },
      read: (key: string) => withDb((c) => c.prepare("SELECT * FROM outbox_entries WHERE outbox_id = ?").get(key) as Record<string, unknown>),
      tryRead: (key: string) => withDb((c) => c.prepare("SELECT * FROM outbox_entries WHERE outbox_id = ?").get(key) as Record<string, unknown> | undefined),
      accept: (key: string, body = `body of ${key}`, extra: { sender?: string; occupantGeneration?: string } = {}) => { withDb((c) => { new MessageStore(c).accept({ messageClass: "content", id: messageId(key), seat: name, sender: extra.sender ?? lead, body, occupantGeneration: extra.occupantGeneration }, targetNode.node(node.id)); }); },
    };
  }

  type F = DeliveryReviewFixture;

  function daemon(s: F, crash = "none", env: NodeJS.ProcessEnv = {}): ChildProcess {
    const err: string[] = [];
    const child = spawn(process.execPath, ["--import", "tsx", CHILD], { cwd: DAEMON_DIR, stdio: ["ignore", "ignore", "pipe"], env: {
      ...core.env, PATH: `${dirname(HC)}:/usr/bin:/bin`, TMPDIR: join(core.root, "h"), OPENRIG_HOME: HOME, MPD_DB: s.db, MPD_DIR: s.dir, MPD_CRASH: crash,
      CODEX_HOME: join(core.root, "h", "codex"), DELIVERY_PORT: String(s.qport), OPENRIG_ACTIVITY_HOOK_TOKEN: TOKEN, ...env,
    } });
    child.stderr.on("data", (b: Buffer) => { err.push(b.toString()); if (err.length > 40) err.shift(); writeFileSync(join(s.dir, "stderr.log"), err.join("")); });
    child.on("exit", (code) => { if (code) writeFileSync(join(s.dir, "child-failed"), err.join("")); });
    children.push(child);
    return child;
  }

  const failed = (s: F) => { if (existsSync(join(s.dir, "child-failed"))) throw new Error(`daemon died: ${readFileSync(join(s.dir, "child-failed"), "utf8").slice(-1800)}`); };
  const hopSaw = async (s: F, line: string, ms = 20_000) => { await until(() => { failed(s); return s.hop(); }, (l) => l.includes(line), `hop ${line}`, ms); };

  /** curl, a real client: the suite's guard refuses fetch to a port it did not register. */
  const http = (s: F, path: string, body?: unknown, as: string | null = s.lead) => {
    const bodyFile = join(s.dir, "req.json");
    if (body !== undefined) writeFileSync(bodyFile, JSON.stringify(body));
    const out = spawnSync("/usr/bin/curl", ["-s", "-w", "\n%{http_code}", ...(as === null ? [] : ["-H", `x-openrig-session: ${as}`]), ...(body === undefined ? [] : ["-X", "POST", "-H", "content-type: application/json", "--data-binary", `@${bodyFile}`]), `http://127.0.0.1:${String(s.qport)}${path}`], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout;
    const at = out.lastIndexOf("\n");
    return { status: Number(out.slice(at + 1)), text: out.slice(0, at) };
  };

  // workspaces-o9o.92: /api/health is read from the store, and the hop's "paused:<reason>" line is written before the pump stores
  // the reason (recordHopPause runs after the hop returns), so one read straight after the line raced the write and failed under a
  // full suite's load. Each health check waits for its words instead, bounded like the hop and state waits.
  const healthSays = async (s: F, ...words: string[]) => {
    await until(() => { failed(s); return http(s, "/api/health").text; }, (t) => words.every((w) => t.includes(w)), `health names ${words.join(" + ")}`, 20_000);
  };

  const state = (s: F, id: string, want: string, ms = 20_000) => until(() => { failed(s); return s.tryRead(id); }, (r) => r?.["message_state"] === want, `${id} ${want}`, ms);
  const agent = (s: F, id: string) => s.log().filter((l) => l.startsWith(`agent ${id} `));
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const screen = async (s: F) => (await core.client.call<{ text: string }>("terminal.read", { terminal: s.address })).text;
  const queueItems = (s: F) => s.withDb((c) => c.prepare("SELECT destination_session AS d, body FROM queue_items").all() as { d: string; body: string }[]);

  /** A Claude seat with an endpoint, so its prompts have a known transcript, as every registered seat has. */
  const withEndpoint = async (s: F) => {
    daemon(s);
    await hopSaw(s, "booted");
    s.flag("register-claude", JSON.stringify({ nodeId: s.nodeId, sessionName: s.name, transcriptPath: join(s.dir, "transcript.jsonl") }));
    await hopSaw(s, "registered");
  };

  const recordSeen = (s: F, id: string, nonce: string, extra: Record<string, unknown>) => {
    mkdirSync(s.seen, { recursive: true });
    writeFileSync(join(s.seen, createHash("sha256").update(`${id}:${nonce}`).digest("hex")), JSON.stringify({ id, nonce, recordedAt: "1999-01-01T00:00:00.000Z", via: "hook", durable: false, ...extra }));
  };

  const deadPid = () => spawnSync("/usr/bin/true").pid;
  const userRecord = (text: string) => JSON.stringify({ parentUuid: null, isSidechain: false, type: "user", message: { role: "user", content: [{ type: "text", text }] }, uuid: "u", timestamp: "1999-01-01T00:00:00.000Z", sessionId: "s" });

  return {
    core,
    HOME,
    get CODEX_SEAT() { return codexSeat; },
    get CLAUDE_SEAT() { return claudeSeat; },
    fixture,
    daemon,
    failed,
    hopSaw,
    healthSays,
    state,
    agent,
    wait,
    screen,
    queueItems,
    http,
    withEndpoint,
    recordSeen,
    deadPid,
    userRecord,
  };
}
