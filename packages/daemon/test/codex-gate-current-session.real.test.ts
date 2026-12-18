// @gate-subprocess-targets: packages/daemon/test/helpers/codex-gate-startup-daemon.ts
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
// workspaces-o9o.87: a Codex seat's message gate reads the rollout of the seat's CURRENT session. The lookup took the newest session row that
// had a resume token, so a seat relaunched fresh (its new session's token not yet known) had its gate read the PREVIOUS session's thread: a
// message delivered into the current rollout read "not seen", and the pump would deliver it again.
//
// A real daemon (helpers/codex-gate-startup-daemon.ts) on a database file and a PRIVATE hc core, with CODEX_HOME a temp folder holding a
// state_5.sqlite whose `threads` row names the OLD session's rollout. The seat's gate.json (what the relay writes at SessionStart) declares the
// CURRENT rollout, which holds the delivered message's marker; the old rollout does not. Asked through the gate startup built, the message must
// read seen.
//
// Runs on a host with `hc` only, like the OF-267 and o9o.31 rows. Not proven: a real Codex process (the rollouts are written by the test, in the
// record shape codex-seat-gate.ts reads, measured on a real 0.166.0 rollout).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { hcTerminalName } from "../src/adapters/hc-seat.js";
import { seatGateFolder, seatGateRoot } from "../src/adapters/hook-seen-store.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { HC, PrivateCore, until } from "./hc-private-core.js";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { codexSeatHomePath } from "../src/domain/provider/codex/codex-seat-home.js";
const here = dirname(fileURLToPath(import.meta.url));
const CHILD = resolve(here, "helpers/codex-gate-startup-daemon.ts");
const SEAT = "cx1@o87-rig";
const OLD_THREAD = "019a0000-0000-7000-8000-0000000old87";
const MESSAGE = "o87-msg-1";
const NONCE = "a1b2c3d4e5f60087";  // a marker nonce is 16 to 64 hex characters (seat-gate-marker MARKER_LINE)
/** A seat whose CURRENT session has its token: the gate reads that thread, whatever gate.json says (here it names no file). */
const TOKEN_SEAT = "cx2@o87-rig";
const CURRENT_THREAD = "019a0000-0000-7000-8000-000000cur087";
const TOKEN_MESSAGE = "o87-msg-2";
const TOKEN_NONCE = "b2c3d4e5f6a10087";
/** o9o.87 review F1 (verify-qa): a live seat with no token yet, and a LATER archived rig's row reusing the same session name with the old thread's
 *  token (the live-first shape latest-row-live-first.test.ts pins). The newest row by name alone is the archived one. */
const LIVE_FIRST_SEAT = "cx3@o87-rig";
const LIVE_FIRST_MESSAGE = "o87-msg-3";
const LIVE_FIRST_NONCE = "c3d4e5f6a1b20087";
/** workspaces-43k2.59 F430: a launched Codex seat runs with CODEX_HOME = its own seat home (codex-seat-home.ts ensureCodexSeatHome), which
 *  does not share the operator's state_*.sqlite, so its thread is recorded in the SEAT home only. The daemon's own CODEX_HOME does not know it. */
const SEAT_HOME_SEAT = "cx4@o87-rig";
const SEAT_HOME_THREAD = "019a0000-0000-7000-8000-00000home087";
const SEAT_HOME_MESSAGE = "o87-msg-4";
const SEAT_HOME_NONCE = "d4e5f6a1b2c30087";

/** A user prompt record carrying `text`, in the shape the Codex gate reads (codexRolloutMarkers). */
const prompt = (text: string) => JSON.stringify({ timestamp: new Date().toISOString(), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });

describe.skipIf(!HC)("a Codex seat's message gate reads its current session's rollout, through the real createDaemon", () => {
  const core = new PrivateCore("o87");
  let dir: string;
  let db: string;
  let home: string;
  let codexHome: string;

  beforeAll(async () => {
    core.start();
    dir = mkdtempSync(join(core.root, "w-"));
    home = join(core.root, "h", "openrig");
    mkdirSync(home, { recursive: true });
    codexHome = join(dir, "codex-home");
    mkdirSync(codexHome);
    // The previous session's thread: an earlier prompt, not this message.
    const oldRollout = join(codexHome, "rollout-old.jsonl");
    writeFileSync(oldRollout, `${prompt("an earlier prompt")}\n`);
    // The current session's rollout: this message, delivered.
    const currentRollout = join(codexHome, "rollout-current.jsonl");
    writeFileSync(currentRollout, `${prompt(`hello\n[openrig-msg ${MESSAGE}:${NONCE}]`)}\n`);
    const state = new Database(join(codexHome, "state_5.sqlite"));
    state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, source TEXT)");
    state.prepare("INSERT INTO threads (id, rollout_path, source) VALUES (?, ?, 'cli')").run(OLD_THREAD, oldRollout);
    const liveFirstRollout = join(codexHome, "rollout-cx3-current.jsonl");
    writeFileSync(liveFirstRollout, `${prompt(`hello\n[openrig-msg ${LIVE_FIRST_MESSAGE}:${LIVE_FIRST_NONCE}]`)}\n`);
    const tokenRollout = join(codexHome, "rollout-cx2.jsonl");
    writeFileSync(tokenRollout, `${prompt(`hello\n[openrig-msg ${TOKEN_MESSAGE}:${TOKEN_NONCE}]`)}\n`);
    state.close();
    // A launched seat's thread is recorded in its own seat home (43k2.59 F430), not the daemon's CODEX_HOME.
    const tokenSeatHome = codexSeatHomePath(home, TOKEN_SEAT);
    mkdirSync(tokenSeatHome, { recursive: true });
    const tokenState = new Database(join(tokenSeatHome, "state_5.sqlite"));
    tokenState.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, source TEXT)");
    tokenState.prepare("INSERT INTO threads (id, rollout_path, source) VALUES (?, ?, 'cli')").run(CURRENT_THREAD, tokenRollout);
    tokenState.close();

    db = join(dir, "d.sqlite");
    const handle = createDb(db);
    migrate(handle, ALL_MIGRATIONS);
    const repo = new RigRepository(new SqliteRigRepositoryRecords(handle));
    const sessions = new SessionRegistry(new SqliteSessionRecords(handle));
    const rig = repo.createRig("o87-rig");
    const node = repo.addNode(rig.id, mintLogicalId("cx1"), { role: "worker", runtime: "codex", cwd: dir });
    const previous = sessions.registerSession(node.id, mintSessionName(SEAT));
    forceSessionStatus(sessions, previous.id, "exited");
    const current = sessions.registerSession(node.id, mintSessionName(SEAT), "fresh");
    forceSessionStatus(sessions, current.id, "running");
    const terminal = await core.client.call<{ id: string }>("terminal.run", {
      argv: ["/bin/sh", "-c", "sleep 600"], name: hcTerminalName(SEAT), labels: { "openrig.seat": SEAT }, no_parent: true, no_notify: true, outlive_parent: true, cwd: dir,
    });
    seedSeatBinding(sessions, node.id, { attachmentType: "hc", tmuxSession: SEAT, terminalAddress: terminal.id });
    const node2 = repo.addNode(rig.id, mintLogicalId("cx2"), { role: "worker", runtime: "codex", cwd: dir });
    const session2 = sessions.registerSession(node2.id, mintSessionName(TOKEN_SEAT));
    expect(updateResumeToken(sessions, session2.id, "codex", CURRENT_THREAD, "operator")).toBe(true);
    forceSessionStatus(sessions, session2.id, "running");
    const terminal2 = await core.client.call<{ id: string }>("terminal.run", {
      argv: ["/bin/sh", "-c", "sleep 600"], name: hcTerminalName(TOKEN_SEAT), labels: { "openrig.seat": TOKEN_SEAT }, no_parent: true, no_notify: true, outlive_parent: true, cwd: dir,
    });
    seedSeatBinding(sessions, node2.id, { attachmentType: "hc", tmuxSession: TOKEN_SEAT, terminalAddress: terminal2.id });
    // The live seat with no token yet, then a later archived rig reusing its session name with the old thread's token.
    const node3 = repo.addNode(rig.id, mintLogicalId("cx3"), { role: "worker", runtime: "codex", cwd: dir });
    const live3 = sessions.registerSession(node3.id, mintSessionName(LIVE_FIRST_SEAT));
    forceSessionStatus(sessions, live3.id, "running");
    const terminal3 = await core.client.call<{ id: string }>("terminal.run", {
      argv: ["/bin/sh", "-c", "sleep 600"], name: hcTerminalName(LIVE_FIRST_SEAT), labels: { "openrig.seat": LIVE_FIRST_SEAT }, no_parent: true, no_notify: true, outlive_parent: true, cwd: dir,
    });
    seedSeatBinding(sessions, node3.id, { attachmentType: "hc", tmuxSession: LIVE_FIRST_SEAT, terminalAddress: terminal3.id });
    // F430: the seat whose thread lives in its own seat home, its current session holding the token; gate.json declares no transcript.
    const seatHome = codexSeatHomePath(home, SEAT_HOME_SEAT);
    mkdirSync(seatHome, { recursive: true });
    const seatHomeRollout = join(seatHome, "rollout-cx4.jsonl");
    writeFileSync(seatHomeRollout, `${prompt(`hello\n[openrig-msg ${SEAT_HOME_MESSAGE}:${SEAT_HOME_NONCE}]`)}\n`);
    const seatState = new Database(join(seatHome, "state_5.sqlite"));
    seatState.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, source TEXT)");
    seatState.prepare("INSERT INTO threads (id, rollout_path, source) VALUES (?, ?, 'cli')").run(SEAT_HOME_THREAD, seatHomeRollout);
    seatState.close();
    const node4 = repo.addNode(rig.id, mintLogicalId("cx4"), { role: "worker", runtime: "codex", cwd: dir });
    const session4 = sessions.registerSession(node4.id, mintSessionName(SEAT_HOME_SEAT));
    expect(updateResumeToken(sessions, session4.id, "codex", SEAT_HOME_THREAD, "operator")).toBe(true);
    forceSessionStatus(sessions, session4.id, "running");
    const terminal4 = await core.client.call<{ id: string }>("terminal.run", {
      argv: ["/bin/sh", "-c", "sleep 600"], name: hcTerminalName(SEAT_HOME_SEAT), labels: { "openrig.seat": SEAT_HOME_SEAT }, no_parent: true, no_notify: true, outlive_parent: true, cwd: dir,
    });
    seedSeatBinding(sessions, node4.id, { attachmentType: "hc", tmuxSession: SEAT_HOME_SEAT, terminalAddress: terminal4.id });
    const oldRig = repo.createRig("o87-old");
    const oldNode = repo.addNode(oldRig.id, mintLogicalId("cx3"), { role: "worker", runtime: "codex", cwd: dir });
    const archivedRow = sessions.registerSession(oldNode.id, mintSessionName(LIVE_FIRST_SEAT));
    expect(updateResumeToken(sessions, archivedRow.id, "codex", OLD_THREAD, "operator")).toBe(true);
    expect(repo.archiveRig(oldRig.id)).toBe(true);
    // workspaces-dnec: a live seat takes a token another node holds only once that node's rig is archived, so cx1's previous
    // session records the old thread here, after the old rig's archive (written earlier, the archived row's write was refused).
    expect(updateResumeToken(sessions, previous.id, "codex", OLD_THREAD, "operator")).toBe(true);
    expect(archivedRow.id > live3.id).toBe(true);  // fixture control: by name alone, the archived row is the newest
    // Each message, already ended (so the daemon's pump leaves it alone), with the nonce its marker carries.
    const store = new MessageStore(handle);
    for (const [id, seat, nonce] of [[MESSAGE, SEAT, NONCE], [TOKEN_MESSAGE, TOKEN_SEAT, TOKEN_NONCE], [LIVE_FIRST_MESSAGE, LIVE_FIRST_SEAT, LIVE_FIRST_NONCE], [SEAT_HOME_MESSAGE, SEAT_HOME_SEAT, SEAT_HOME_NONCE]] as const) {
      store.accept({ id: messageId(id), seat, sender: "lead@o87-rig", body: "hello", messageClass: "content" }, targetNodeAtAdmission(testOutboxPorts(handle).seatDirectory, seat));
      handle.prepare("UPDATE outbox_entries SET native_nonce = ?, message_state = 'received' WHERE outbox_id = ?").run(nonce, id);
    }
    handle.close();
    const gateDir2 = join(seatGateRoot(home), seatGateFolder(TOKEN_SEAT));
    mkdirSync(gateDir2, { recursive: true });
    writeFileSync(join(gateDir2, "gate.json"), JSON.stringify({ version: 3 }));
    const gateDir4 = join(seatGateRoot(home), seatGateFolder(SEAT_HOME_SEAT));
    mkdirSync(gateDir4, { recursive: true });
    writeFileSync(join(gateDir4, "gate.json"), JSON.stringify({ version: 3 }));
    const gateDir3 = join(seatGateRoot(home), seatGateFolder(LIVE_FIRST_SEAT));
    mkdirSync(gateDir3, { recursive: true });
    writeFileSync(join(gateDir3, "gate.json"), JSON.stringify({ version: 3, transcriptPath: liveFirstRollout }));
    // What the relay writes at the current session's SessionStart: this seat's gate, and the file its prompts land in.
    const gateDir = join(seatGateRoot(home), seatGateFolder(SEAT));
    mkdirSync(gateDir, { recursive: true });
    writeFileSync(join(gateDir, "gate.json"), JSON.stringify({ version: 3, transcriptPath: currentRollout }));
  }, 60_000);
  afterAll(() => { core.stop(); });

  /** The gate's answer, from the daemon startup built, for one message to one seat. */
  async function ask(seat: string, message: string): Promise<{ hasGate: boolean; answer: { kind: string } | null }> {
    const out = join(dir, `answer-${message}.json`);
    const env: NodeJS.ProcessEnv = {
      ...core.env, PATH: `${dirname(HC)}:/usr/bin:/bin`, TMPDIR: join(core.root, "h"), OPENRIG_HOME: home, OPENRIG_NO_KERNEL: "1",
      CODEX_HOME: codexHome, CGS_DB: db, CGS_OUT: out, CGS_SEAT: seat, CGS_MESSAGE: message,
    };
    const stderr: string[] = [];
    const child = spawn(process.execPath, ["--import", "tsx", CHILD], { cwd: resolve(here, ".."), env, stdio: ["ignore", "ignore", "pipe"] });
    child.stderr.on("data", (b: Buffer) => { stderr.push(b.toString()); if (stderr.length > 40) stderr.shift(); });
    try {
      await until(() => Promise.resolve(existsSync(out) || child.exitCode !== null), (done) => done, "the daemon's answer", 90_000);
      if (!existsSync(out)) throw new Error(`daemon died: ${stderr.join("").slice(0, 1500)}`);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    return JSON.parse(readFileSync(out, "utf8")) as { hasGate: boolean; answer: { kind: string } | null };
  }

  it("a seat relaunched fresh, its token not yet known: a message in its current rollout reads seen, not the previous thread's not seen", async () => {
    const result = await ask(SEAT, MESSAGE);
    expect(result.hasGate, "startup built a gate for the Codex seat").toBe(true);
    expect(result.answer).toMatchObject({ kind: "seen" });
  }, 120_000 * MAX_LOAD_SCALE);

  it("o9o.87 review F1: a later archived rig's row with the same name and an old token is not the live seat's current session", async () => {
    const result = await ask(LIVE_FIRST_SEAT, LIVE_FIRST_MESSAGE);
    expect(result.hasGate).toBe(true);
    expect(result.answer).toMatchObject({ kind: "seen" });
  }, 120_000 * MAX_LOAD_SCALE);

  it("workspaces-43k2.59 F430: a launched seat's thread recorded only in its own seat home: the gate reads it there", async () => {
    const result = await ask(SEAT_HOME_SEAT, SEAT_HOME_MESSAGE);
    expect(result.hasGate).toBe(true);
    expect(result.answer).toMatchObject({ kind: "seen" });
  }, 120_000 * MAX_LOAD_SCALE);

  it("a seat whose current session has its token: the gate reads that session's thread", async () => {
    const result = await ask(TOKEN_SEAT, TOKEN_MESSAGE);
    expect(result.hasGate).toBe(true);
    expect(result.answer).toMatchObject({ kind: "seen" });
  }, 120_000 * MAX_LOAD_SCALE);
});
