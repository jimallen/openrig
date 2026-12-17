import { readPersonaRoleBytes } from "../../src/adapters/node-guarded-file-reader.js";
// OF-241: one lifecycle operation, end to end, on a real daemon and a private hc core, observed for the identity reconciler (OF-235).
// The real createDaemon, its real routes, the real services and the real delivery guard; stubbed through DaemonOptions and the runtime registry and nothing else
// (the seat's runtime adapter, which types a stub program into the shell the real launcher made; the gate and hop of the handover). The child records, at the
// adapter boundary, whether the guard's lifecycle lease holds the seat when a terminal is ended (killSession), replaced (respawnPane) or made (createSession) and
// again when the call has returned, i.e. when the new terminal is labelled; and polls the daemon's own SeatIdentityReconciler (four times, from a context outside
// every lease, as the 5 s timer runs) inside each of those gaps. It writes one JSON report; lifecycle-ops.real.test.ts asserts on it.
// Env: LOD_OP (handover | fresh), LOD_DB, LOD_DIR, plus the private core's env (HC_SESSION, HOME, XDG_*) from the parent.
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HcClient } from "../../src/adapters/hc-client.js";
import { hcTerminalName } from "../../src/adapters/hc-seat.js";
import { HcAdapter } from "../../src/adapters/hc-adapter.js";
import { StubRuntimeAdapter } from "../../src/adapters/stub-runtime-adapter.js";
import type { TmuxAdapter } from "../../src/adapters/tmux.js";
import type { NodeBinding } from "../../src/domain/runtime-adapter.js";
import { DEFAULT_SYSTEM_WORLD_MANIFEST } from "../../src/domain/system-world.js";
import { RigSpecCodec } from "../../src/domain/rigspec-codec.js";
import { RigRepository } from "../../src/domain/rig-repository.js";
import { SessionRegistry } from "../../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../../src/adapters/sqlite-session-records.js";
import { SqliteSeatReader } from "../../src/adapters/sqlite-seat-reader.js";
import { messageId, type GateLookup, type LastHop, type LastHopResult, type SeatGate } from "../../src/domain/seat-messaging/ports.js";
import { createDaemon } from "../../src/startup.js";
import { logicalId as mintLogicalId } from "../../src/domain/logical-id.js";
import { rigId as mintRigId } from "../../src/domain/rig-id.js";
import { forceSessionStatus } from "./force-session-status.js";
import { forceStartupStatus } from "./force-startup-status.js";
import { nodeId as mintNodeId } from "../../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../../src/domain/session-name.js";
import { createNodeWorkspaceRepository } from "../../src/adapters/node-workspace-repository.js";
import { gateRecordAt } from "./gate-record.js";
import { SqliteRigRepositoryRecords } from "../../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./test-seat-binding.js";
import { must } from "./must.js";
const { LOD_OP: op, LOD_DB: dbPath, LOD_DIR: dir } = process.env;
if (!op || !dbPath || !dir) throw new Error("LOD_OP, LOD_DB and LOD_DIR are required");
const POLLS = Number(process.env["LOD_POLLS"] ?? 4);
const SEATS = Number(process.env["LOD_SEATS"] ?? 2);   // restore op: how many seats the rig has
const SEAT_COMMAND = "exec sleep 3000";
const client = new HcClient();
const outside = AsyncLocalStorage.snapshot();   // taken before any lease: the polls run here, as the reconciler's timer does

type Event = Record<string, unknown>;
const events: Event[] = [];
const note = (event: Event) => { events.push(event); appendFileSync(join(dir, "events.log"), `${JSON.stringify(event)}\n`); };

const gate: SeatGate = {
  version: 1,
  lookup(_seat, id): Promise<GateLookup> {
    const path = join(dir, "seen", id);
    return Promise.resolve(existsSync(path) ? { kind: "seen", record: gateRecordAt(messageId(id), statSync(path).mtime.toISOString()) } : { kind: "not_seen" });
  },
};
const tmuxRef: { current?: TmuxAdapter } = {};
const hop: LastHop = {
  attempt(message) {
    if (op === "persona") note({ kind: "persona-packet-observation", id: message.ids[0], containsRole: message.body.includes("private test persona") });
    return must(must(tmuxRef.current).deliveryGuard).operation<LastHopResult>(message.seat, async () => {
      const id = message.ids[0];
      await client.call("terminal.send", { terminal: hcTerminalName(message.seat), text: `[openrig-msg id=${id}] ${message.body.replace(/\s+/g, " ")}\r` }, { timeoutMs: 8_000 });
      // The seat is a stub that does not run an agent: it records the id the way a gate would.
      appendFileSync(join(dir, "gate.log"), `${id}\n`);
      writeFileSync(join(dir, "seen", String(id)), "");
      return { kind: "sent" };
    }).catch((): LastHopResult => ({ kind: "paused", reason: "busy" }));
  },
};

const daemon = await createDaemon({ dbPath, seatMessagingPorts: { gateFor: () => gate, hopFor: () => hop }, messagePumpTiming: { tickMs: 40, backoffMs: [120_000] } });
const tmux = daemon.deps.tmuxAdapter;
tmuxRef.current = tmux;
const db = daemon.db;
const guard = must(tmux.deliveryGuard);
const reconciler = must(daemon.deps.seatIdentityReconciler);
const verdicts = new SqliteSeatReader(db);
const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
const sessions = new SessionRegistry(new SqliteSessionRecords(db));

const nodeOfSeat = (name: string): string | null =>
  (db.prepare("SELECT n.id AS id FROM nodes n JOIN sessions s ON s.node_id = n.id WHERE s.session_name = ? ORDER BY s.created_at DESC LIMIT 1").get(name) as { id: string } | undefined)?.id ?? null;
const missing = () => (db.prepare("SELECT n.id AS id, s.session_name AS seat FROM nodes n JOIN sessions s ON s.node_id = n.id AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1) WHERE s.status IN ('running','detached')").all() as { id: string; seat: string }[])
  .filter((row) => verdicts.identityForNode(mintNodeId(row.id))?.reason === "session_missing").map((row) => row.seat);
async function pollInGap(phase: string, seat: string) {
  for (let i = 0; i < POLLS; i++) { await outside(() => reconciler.reconcileAll()); note({ kind: "poll", phase, seat, missing: missing() }); }
}

type Labels = Record<string, string>;
/** The node a terminal belongs to, from the labels the launch wrote (its OPENRIG_NODE_ID identity label), else from the seat's session row. */
const nodeOfLabels = (labels: Labels): string | null => {
  const entry = Object.entries(labels).find(([key, value]) => key.endsWith("OPENRIG_NODE_ID") && value !== "1");
  return entry?.[1] ?? (labels["openrig.seat"] ? nodeOfSeat(labels["openrig.seat"]) : null);
};
const held = (nodeId: string | null) => nodeId !== null && guard.lifecycleHeld(mintNodeId(nodeId));

// Record at the core's own calls, the one place every kill, respawn and creation passes through (HcLifecycle.kill, respawnUnchecked, HcHost.createSession):
//   terminal.kill -> the seat's terminal is gone: note whether the lease holds the seat, then poll four times in the absence (a respawn runs the new program only after this
//                    returns, so these polls are inside the respawn's own gap);
//   terminal.run  -> a terminal is made and labelled: note whether the lease holds the seat when the call has returned.
if (!(tmux instanceof HcAdapter)) throw new Error("the daemon's seat host is not hc");
const hcClient = tmux.client;
const originalCall = hcClient.call.bind(hcClient);
const patchedCall = async (method: string, params?: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<unknown> => {
  if (process.env["LOD_TRACE"] && /terminal\.(kill|run|get|list|signal|hangup)/.test(method)) note({ kind: "trace", method, terminal: params?.["terminal"] });
  if (method === "terminal.kill") {
    const before = await originalCall<{ labels: Labels }>("terminal.get", { terminal: params?.["terminal"] }).catch(() => null);
    const node = before ? nodeOfLabels(before.labels) : null;
    const seat = before?.labels["openrig.seat"] ?? String(params?.["terminal"]);
    const result = await originalCall(method, params, options);
    note({ kind: "terminal.kill", seat, heldAfterKill: held(node) });
    await pollInGap("terminal.kill", seat);
    return result;
  }
  const labelsOfRun = method === "terminal.run" ? (params?.["labels"] as Labels | undefined) : undefined;
  const runSeat = labelsOfRun?.["openrig.seat"];
  const runNode = runSeat ? ((must(params)["env"] as Record<string, string> | undefined)?.["OPENRIG_NODE_ID"] ?? nodeOfLabels(labelsOfRun)) : null;
  // The seat's terminal is about to be made: it is absent now (killed, ended, or never made), and the seat's row may already say running. Poll in that gap.
  if (runSeat) { note({ kind: "terminal.run-begin", seat: runSeat, heldBeforeRun: held(runNode) }); await pollInGap("pre-run", runSeat); }
  const result = await originalCall(method, params, options);
  if (runSeat) note({ kind: "terminal.run", seat: runSeat, heldWhenLabelled: held(runNode) });
  return result;
};
Object.defineProperty(hcClient, "call", { value: patchedCall, configurable: true, writable: true });

// A respawn of a terminal whose program already ended (the handover's successor launcher stops the retiree by signal and waits for it, then respawns) calls no
// terminal.kill; the gap is between the program's end and the new terminal, and the pre-run poll above is inside it. Note the lease at the respawn's start.
const respawnOriginal = tmux.respawnPane.bind(tmux);
Object.defineProperty(tmux, "respawnPane", {
  configurable: true, writable: true,
  value: async (...args: Parameters<HcAdapter["respawnPane"]>) => {
    const target = String(args[0]);
    const before = await originalCall<{ labels: Labels; state: string }>("terminal.get", { terminal: target }).catch(() => null);
    const seat = before?.labels["openrig.seat"] ?? target;
    note({ kind: "respawn-begin", seat, state: before?.state ?? null, held: held(before ? nodeOfLabels(before.labels) : null) });
    return respawnOriginal(...args);
  },
});

let failLaunch = false;   // the instantiate op: every member's harness fails to start, so the launch of the whole rig fails and its cleanup runs
const adapter = Object.assign(new StubRuntimeAdapter({ workspaceRepository: createNodeWorkspaceRepository(), tmux }), {
  async launchHarness(binding: NodeBinding) {
    if (op === "persona") note({ kind: "persona-harness-launch" });
    if (failLaunch) return { ok: false as const, error: "OF-241: the stub harness refuses to start" };
    const typed = await tmux.sendShellCommand(must(binding.tmuxSession), SEAT_COMMAND);
    return typed.ok ? { ok: true as const } : { ok: false as const, error: typed.message };
  },
  checkReady() { if (op === "persona") note({ kind: "persona-harness-ready" }); return Promise.resolve({ ready: true }); },
});
must(daemon.deps.runtimeAdapters)["stub"] = adapter;

/** A running seat of runtime stub with a live terminal, bound the way an hc launch binds it. */
async function seedSeat(rigName: string, logical: string, seat: string, runtime: "stub" | "codex" = "stub") {
  const rig = rigs.createRig(rigName);
  const node = rigs.addNode(rig.id, mintLogicalId(logical), { role: "worker", runtime, cwd: dir });
  const session = sessions.registerSession(node.id, mintSessionName(seat));
  forceSessionStatus(sessions, session.id, "running");
  forceStartupStatus(sessions, session.id, "ready", "2026-11-01T12:00:00Z");
  await client.call("terminal.run", { argv: ["/bin/sh", "-c", SEAT_COMMAND], name: hcTerminalName(seat), labels: { "openrig.seat": seat }, no_parent: true, no_notify: true, outlive_parent: true, cwd: dir });
  const [pane] = await tmux.listPanes(seat);
  seedSeatBinding(sessions, node.id, { attachmentType: "hc", tmuxSession: seat, terminalAddress: must(pane).id });
  sessions.mintOccupantTenure(node.id, "fresh");
  db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', ?)").run(node.id, runtime);
  return { rig, node, session };
}

async function seedSibling(rigId: string, logical: string, seat: string) {
  const node = rigs.addNode(mintRigId(rigId), mintLogicalId(logical), { role: "worker", runtime: "stub", cwd: dir });
  const session = sessions.registerSession(node.id, mintSessionName(seat));
  forceSessionStatus(sessions, session.id, "running");
  forceStartupStatus(sessions, session.id, "ready", "2026-11-01T12:00:00Z");
  await client.call("terminal.run", { argv: ["/bin/sh", "-c", SEAT_COMMAND], name: hcTerminalName(seat), labels: { "openrig.seat": seat }, no_parent: true, no_notify: true, outlive_parent: true, cwd: dir });
  const [pane] = await tmux.listPanes(seat);
  seedSeatBinding(sessions, node.id, { attachmentType: "hc", tmuxSession: seat, terminalAddress: must(pane).id });
  sessions.mintOccupantTenure(node.id, "fresh");
  db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'stub')").run(node.id);
  return { node, session };
}

const post = async (path: string, body: unknown): Promise<{ status: number; body: unknown }> => {
  const response = await daemon.app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) };
};

let seatName = "";
let controlNode: string;   // the node whose seat the control crashes after the operation
let result: unknown = null;
try {
  if (op === "i7u4") {
    seatName = "dev-impl2@i7u4-private";
    const seeded = await seedSeat("i7u4-private", "dev.impl2", seatName, "codex");
    controlNode = seeded.node.id;
    const root = join(homedir(), ".agents-release");
    const oldRelease = join(root, "old");
    const newRelease = join(root, "new");
    for (const release of [oldRelease, newRelease]) {
      mkdirSync(join(release, "agents", "impl", "guidance"), { recursive: true });
      writeFileSync(join(release, "agents", "impl", "agent.yaml"), 'name: impl\nversion: "1.0"\nprofiles:\n  default:\n    uses:\n      skills: []\nstartup:\n  files: []\n  actions: []\n');
      writeFileSync(join(release, "rig.yaml"), 'version: "0.2"\nname: i7u4-private\npods:\n  - id: dev\n    label: Dev\n    members:\n      - id: impl\n        runtime: codex\n        agent_ref: local:agents/impl\n        profile: default\n        cwd: .\n    edges: []\nedges: []\n');
    }
    mkdirSync(join(must(process.env["OPENRIG_HOME"]), "context", "system"), { recursive: true });
    writeFileSync(join(must(process.env["OPENRIG_HOME"]), "context", "system", "system-world.yaml"), DEFAULT_SYSTEM_WORLD_MANIFEST);
    symlinkSync(newRelease, join(root, "current"));
    rigs.setRigSpecSource(seeded.rig.id, join(root, "current", "rig.yaml"));
    rigs.setNodeIdentityRefs(seeded.node.id, { agentRef: `path:${join(oldRelease, "agents", "impl")}`, profile: "old" });
    const plan = () => post(`/api/seat/launch-plan/${encodeURIComponent(seatName)}`, { fresh: true, stop: true });
    const before = await plan();
    const dry = await post(`/api/seat/apply-spec/${encodeURIComponent(seatName)}`, {});
    const dryIdentity = rigs.getRig(seeded.rig.id)?.nodes.find(n => n.id === seeded.node.id);
    const apply = await post(`/api/seat/apply-spec/${encodeURIComponent(seatName)}`, { yes: true, operator: "operator@private", reason: "adopt spec" });
    const after = await plan();
    const detail = await daemon.deps.podInstantiator.readSeatStartupFromSpec({ rigId: seeded.rig.id, nodeId: seeded.node.id, adapter: must(must(daemon.deps.runtimeAdapters)["codex"]), sessionName: seatName });
    note({ kind: "i7u4-proof", before, dry, dryIdentity, apply, after, detail, identity: rigs.getRig(seeded.rig.id)?.nodes.find(n => n.id === seeded.node.id), audit: db.prepare("SELECT payload FROM events WHERE type = 'node.spec_fields_applied'").all() });
    result = apply;
  } else if (op === "renewal") {
    seatName = "dev@lod-renewal";
    const seeded = await seedSeat("lod-renewal", "dev", seatName, "codex");
    controlNode = seeded.node.id;
    const chief = rigs.addNode(seeded.rig.id, mintLogicalId("chief"), { role: "chief-of-staff", runtime: "stub", cwd: dir });
    sessions.registerSession(chief.id, mintSessionName("chief@lod-renewal"));
    must(daemon.deps.runtimeAdapters)["codex"] = adapter;
    const generation = must(sessions.currentOccupantTenure(seeded.node.id)).generationUuid;
    const activity = must(daemon.deps.agentActivityStore);
    const started = activity.recordHookEvent({ nodeId: seeded.node.id, runtime: "codex", hookEvent: "UserPromptSubmit", generation });
    note({ kind: "renewal-started", ok: started.ok });
    const before = await client.call<{ address: string }>("terminal.get", { terminal: hcTerminalName(seatName) });
    const request = await post(`/api/seat/handover/${encodeURIComponent(seatName)}`, { reason: "private renewal proof", ...(process.env["LOD_RENEWAL_DEFAULT"] === "1" ? {} : { source: "fresh" }), whenIdle: true, operator: "lead@lod-renewal" });
    await must(daemon.deps.pendingRenewalRunner).tick();
    const working = await client.call<{ address: string }>("terminal.get", { terminal: hcTerminalName(seatName) });
    note({ kind: "renewal-working", request: request.status, unchanged: before.address === working.address, rows: must(daemon.deps.pendingRenewals).list(seatName) });
    const ended = activity.recordHookEvent({ nodeId: seeded.node.id, runtime: "codex", hookEvent: "Stop", generation });
    note({ kind: "renewal-ended", ok: ended.ok });
    await must(daemon.deps.pendingRenewalRunner).tick();
    const first = await client.call<{ address: string }>("terminal.get", { terminal: hcTerminalName(seatName) });
    note({ kind: "renewal-first-idle", unchanged: before.address === first.address, rows: must(daemon.deps.pendingRenewals).list(seatName) });
    await must(daemon.deps.pendingRenewalRunner).tick();
    const after = await client.call<{ address: string }>("terminal.get", { terminal: hcTerminalName(seatName) });
    await must(daemon.deps.pendingRenewalRunner).tick();
    const afterAgain = await client.call<{ address: string }>("terminal.get", { terminal: hcTerminalName(seatName) });
    note({ kind: "renewal-after", replaced: before.address !== after.address, once: after.address === afterAgain.address, rows: must(daemon.deps.pendingRenewals).list(seatName) });
    result = request;
  } else if (op === "persona") {
    seatName = "dev-impl@dw2z-private";
    const seeded = await seedSeat("dw2z-private", "dev.impl", seatName);
    controlNode = seeded.node.id;
    const root = join(homedir(), ".agents-release");
    const release = join(root, "release-a");
    const role = join(release, "role.md");
    mkdirSync(release, { recursive: true });
    writeFileSync(role, "private test persona");
    symlinkSync(release, join(root, "current"));
    const file = { orientation: "role", path: "role.md", absolutePath: join(root, "current", "role.md"), ownerRoot: join(root, "current"), deliveryHint: "send_text", required: true, appliesOn: ["fresh_start", "restore"] };
    db.prepare("UPDATE node_startup_context SET resolved_files_json = ? WHERE node_id = ?").run(JSON.stringify([file]), seeded.node.id);
    const personaMode = process.env["DW2Z_MODE"] ?? "normal";
    let successorPhase = false;
    Object.defineProperty(adapter, "deliverStartup", { configurable: true, value: async (files: typeof file[], _binding: unknown, sendText?: (text: string, startupFile: typeof file) => Promise<void>) => {
      if (successorPhase && files.length) note({ kind: "persona-successor-delivery-attempt", paths: files.map((entry) => entry.path) });
      if (successorPhase && personaMode === "failed" && files.length) return { delivered: 0, failed: [{ path: must(files[0]).path, error: "private fixture failure" }], deliveredRoleFiles: [] };
      const deliveredFiles = [];
      for (const entry of files) {
        const { raw: bytes, realPath } = readPersonaRoleBytes(entry.absolutePath);
        if (entry.deliveryHint === "send_text") {
          if (!sendText) throw new Error("private proof requires a real startup send callback");
          await sendText(bytes.toString("utf8"), entry);
          if (successorPhase && personaMode === "retry") await sendText(bytes.toString("utf8"), entry);
        } else {
          writeFileSync(join(dir, "AGENTS.md"), bytes);
        }
        note({ kind: "persona-startup-delivered", path: entry.path });
        if (entry.orientation === "role") {
          note({ kind: "persona-role-delivered", absolutePath: entry.absolutePath });
          deliveredFiles.push({ absolutePath: entry.absolutePath, realPath, digest: createHash("sha256").update(bytes).digest("hex") });
        }
      }
      return { delivered: files.length, failed: [], deliveredFiles, deliveredRoleFiles: files.filter((entry) => entry.orientation === "role").map((entry) => entry.absolutePath) };
    } });
    const fresh = await post(`/api/seat/launch/${encodeURIComponent(seatName)}`, { fresh: true, stop: true, reason: "private provenance proof", operator: "lead@system", startupFrom: "stored" });
    const readPersona = async () => {
      const response = await daemon.app.request(`/api/rigs/${seeded.rig.id}/nodes`);
      const body: unknown = await response.json();
      return body;
    };
    note({ kind: "persona-fresh", fresh, nodes: await readPersona() });
    successorPhase = true;
    if (personaMode === "pre") db.prepare("UPDATE node_startup_context SET resolved_files_json = ? WHERE node_id = ?").run(JSON.stringify([{ ...file, deliveryHint: "guidance_merge" }]), seeded.node.id);
    if (personaMode === "unmarked") db.prepare("UPDATE node_startup_context SET resolved_files_json = ? WHERE node_id = ?").run(JSON.stringify([{ path: file.path, absolutePath: file.absolutePath, ownerRoot: file.ownerRoot, deliveryHint: file.deliveryHint, required: file.required, appliesOn: file.appliesOn }]), seeded.node.id);
    if (personaMode === "missing") db.prepare("UPDATE node_startup_context SET resolved_files_json = '[]' WHERE node_id = ?").run(seeded.node.id);
    if (personaMode === "multi" || personaMode === "duplicate" || personaMode === "ambiguous") {
      const extraPath = join(dir, "extra.md"); writeFileSync(extraPath, "private extra startup");
      const extra = { path: personaMode === "duplicate" ? file.path : "extra.md", absolutePath: extraPath, ownerRoot: dir, deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"], ...(personaMode === "ambiguous" ? { orientation: "role" } : {}) };
      db.prepare("UPDATE node_startup_context SET resolved_files_json = ? WHERE node_id = ?").run(JSON.stringify([file, extra]), seeded.node.id);
    }
    if (personaMode === "unmapped") {
      const other = join(dir, "external-role.md"); writeFileSync(other, "external role");
      db.prepare("UPDATE node_startup_context SET resolved_files_json = ? WHERE node_id = ?").run(JSON.stringify([{ ...file, absolutePath: other, ownerRoot: dir }]), seeded.node.id);
    }
    result = await post(`/api/seat/handover/${encodeURIComponent(seatName)}`, { reason: "private provenance proof", source: "fresh", operator: "lead@system" });
    note({ kind: "persona-handover", handover: result, nodes: await readPersona(), provenanceRows: db.prepare("SELECT count(*) AS n FROM persona_launch_provenance WHERE node_id = ?").get(seeded.node.id), managedFiles: [join(dir, "CLAUDE.md"), join(dir, "AGENTS.md"), join(homedir(), "CLAUDE.md"), join(homedir(), "AGENTS.md")].map((path) => ({ path, exists: existsSync(path), containsRole: existsSync(path) && readFileSync(path, "utf8").includes("private test persona") })) });
  } else if (op === "handover") {
    seatName = "dev@lod-handover";
    controlNode = (await seedSeat("lod-handover", "dev", seatName)).node.id;
    await outside(() => reconciler.reconcileAll());
    result = await post(`/api/seat/handover/${encodeURIComponent(seatName)}`, { reason: "OF-241", source: "fresh", operator: "lead@system" });
  } else if (op === "fresh") {
    seatName = "dev-impl@lod-fresh";
    controlNode = (await seedSeat("lod-fresh", "dev.impl", seatName)).node.id;
    await outside(() => reconciler.reconcileAll());
    result = await post(`/api/seat/launch/${encodeURIComponent(seatName)}`, { fresh: true, stop: true, reason: "OF-241", operator: "lead@system", startupFrom: "stored" });
  } else if (op === "restore") {
    // rig down (snapshot, kill every terminal), then rig up --existing (restore from that snapshot): SEATS seats, all started fresh from their stored startup files
    // (the stub keeps no conversation to resume). The wall time of each step is noted: it is what a multi-seat restore holds its leases for, without a real agent's start-up.
    const nodes: { id: string; logical: string }[] = [];
    const first = await seedSeat("lod-restore", "dev.s0", "dev-s0@lod-restore");
    seatName = "dev-s0@lod-restore"; controlNode = first.node.id; nodes.push({ id: first.node.id, logical: "dev.s0" });
    for (let i = 1; i < SEATS; i++) { const sibling = await seedSibling(first.rig.id, `dev.s${String(i)}`, `dev-s${String(i)}@lod-restore`); nodes.push({ id: sibling.node.id, logical: `dev.s${String(i)}` }); }
    await outside(() => reconciler.reconcileAll());
    const t0 = performance.now();
    const down = await post("/api/down", { rigId: first.rig.id, snapshot: true });
    const t1 = performance.now();
    note({ kind: "down", status: down.status, ms: Math.round(t1 - t0) });
    // The longest a lifecycle lease is seen held while the restore runs, from this process's own view of the lease table.
    const leaseState: { heldSince: number | null } = { heldSince: null }; let longestHeldMs = 0; let maxHeldSeats = 0;
    const watch = setInterval(() => {
      const count = guard.lifecycleHeldCount();
      maxHeldSeats = Math.max(maxHeldSeats, count);
      if (count > 0 && leaseState.heldSince === null) leaseState.heldSince = performance.now();
      if (count === 0 && leaseState.heldSince !== null) { longestHeldMs = Math.max(longestHeldMs, performance.now() - leaseState.heldSince); leaseState.heldSince = null; }
    }, 20);
    const up = await post("/api/up", { sourceRef: "lod-restore", freshLogicalIds: nodes.map((n) => n.logical), startupFrom: "stored" });
    const t2 = performance.now();
    note({ kind: "up", status: up.status, ms: Math.round(t2 - t1), body: JSON.stringify(up.body).slice(0, 300) });
    for (let i = 0; i < 240; i++) {
      const running = nodes.every((n) => (db.prepare("SELECT status FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(n.id) as { status: string } | undefined)?.status === "running");
      if (running) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    clearInterval(watch);
    if (leaseState.heldSince !== null) longestHeldMs = Math.max(longestHeldMs, performance.now() - leaseState.heldSince);
    note({ kind: "restore-timing", seats: SEATS, downMs: Math.round(t1 - t0), upMs: Math.round(t2 - t1), allRunningMs: Math.round(performance.now() - t1), longestLeaseHeldMs: Math.round(longestHeldMs), maxLeasesHeld: maxHeldSeats });
    result = { down, up };
  } else if (op === "relaunch") {
    // rig seat stop, then rig node launch: the seat's terminal is ended by the stop and made again by the node launch.
    seatName = "dev-a@lod-relaunch";
    const a = await seedSeat("lod-relaunch", "dev.a", seatName);
    controlNode = a.node.id;
    await outside(() => reconciler.reconcileAll());
    const stop = await post(`/api/seat/stop/${encodeURIComponent(seatName)}`, { reason: "OF-241", operator: "lead@system" });
    note({ kind: "stop", status: stop.status });
    result = await post(`/api/rigs/${a.rig.id}/nodes/${encodeURIComponent("dev.a")}/launch`, {});
  } else if (op === "instantiate") {
    // A rig of one member whose harness fails to start: every member fails, and the instantiator's cleanup ends the terminals it launched and deletes the rig.
    // The control seat is another rig's, untouched by it.
    seatName = "dev-ctl@lod-inst-ctl";
    controlNode = (await seedSeat("lod-inst-ctl", "dev.ctl", seatName)).node.id;
    await outside(() => reconciler.reconcileAll());
    mkdirSync(join(dir, "agents", "impl"), { recursive: true });
    writeFileSync(join(dir, "agents", "impl", "agent.yaml"), 'name: impl\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []\n');
    const yaml = RigSpecCodec.serialize({ version: "0.2", name: "lod-inst", pods: [{ id: "dev", label: "Dev", members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "stub", cwd: dir }], edges: [] }], edges: [] });
    // A launched member resolves the System World; a fresh OPENRIG_HOME has none.
    mkdirSync(join(must(process.env["OPENRIG_HOME"]), "context", "system"), { recursive: true });
    writeFileSync(join(must(process.env["OPENRIG_HOME"]), "context", "system", "system-world.yaml"), DEFAULT_SYSTEM_WORLD_MANIFEST);
    failLaunch = true;
    const instantiated = await daemon.deps.podInstantiator.instantiate(yaml, dir);
    failLaunch = false;
    result = { status: instantiated.ok ? 200 : 500, body: JSON.parse(JSON.stringify(instantiated)) as unknown };
    note({ kind: "instantiate", ok: instantiated.ok, detail: JSON.stringify(instantiated).slice(0, 1500) });
  } else if (op === "legacy-instantiate") {
    // RigInstantiator.instantiate (the flat-spec path): its only member fails to launch (the node launcher is made to refuse it: preflight already rejects every cause that is checkable beforehand, a duplicate name or a missing folder), so every member fails and its cleanup runs under the lifecycle lease. launchedSessionNames is empty whenever that cleanup runs (it is
    // filled only by a launch that succeeded, and the cleanup runs only when none did), so its kill loop ends no terminal: the one effect under the lease is deleting the rig.
    // Noted: the lease at that delete. The control seat is another rig's.
    seatName = "dev-ctl@lod-leg-ctl";
    controlNode = (await seedSeat("lod-leg-ctl", "dev.ctl", seatName)).node.id;
    await outside(() => reconciler.reconcileAll());
    Object.defineProperty(daemon.deps.nodeLauncher, "launchNode", {
      configurable: true, writable: true,
      value: () => Promise.resolve({ ok: false as const, code: "launch_failed", message: "OF-241: the launcher refuses this member" }),
    });
    const repo = daemon.deps.rigRepo;
    const deleteRig = repo.deleteRig.bind(repo);
    Object.defineProperty(repo, "deleteRig", {
      configurable: true, writable: true,
      value: (rigId: string) => {
        const nodeIds = (db.prepare("SELECT id FROM nodes WHERE rig_id = ?").all(rigId) as { id: string }[]).map((n) => n.id);
        note({ kind: "rig-delete", nodes: nodeIds.length, heldNodes: nodeIds.filter((id) => guard.lifecycleHeld(mintNodeId(id))).length });
        deleteRig(mintRigId(rigId));
      },
    });
    const outcome = await daemon.deps.rigInstantiator.instantiate({ schemaVersion: 1, name: "lod-leg", version: "1.0.0", nodes: [{ id: "dev", runtime: "claude-code", role: "worker", cwd: dir }], edges: [] });
    result = { status: outcome.ok ? 200 : 500, body: JSON.parse(JSON.stringify(outcome)) as unknown };
    note({ kind: "legacy-instantiate", ok: outcome.ok, detail: JSON.stringify(outcome).slice(0, 600) });
  } else throw new Error(`unknown LOD_OP ${op}`);
  // The control, after the operation (the lease is released): a crash outside any lease reports, on the second poll and not the first. The seat is the node's
  // current one: a restore or a node launch may name the new session differently.
  seatName = (db.prepare("SELECT session_name FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(controlNode) as { session_name: string }).session_name;
  const after = nodeOfSeat(seatName);
  note({ kind: "after-op", heldAfterOp: after !== null && guard.lifecycleHeld(mintNodeId(after)), missing: missing(), rows: process.env["LOD_TRACE"] ? db.prepare("SELECT session_name, status, startup_status FROM sessions ORDER BY id").all() : undefined });
  await client.call("terminal.kill", { terminal: hcTerminalName(seatName) }).catch((error: unknown) => { note({ kind: "control-kill-failed", error: String(error) }); });
  await outside(() => reconciler.reconcileAll()); note({ kind: "control-poll", n: 1, missing: missing() });
  await outside(() => reconciler.reconcileAll()); note({ kind: "control-poll", n: 2, missing: missing() });
} catch (error) {
  note({ kind: "child-error", error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
}
writeFileSync(join(dir, "report.json"), JSON.stringify({ op, seat: seatName, result, events }));
process.exit(0);
