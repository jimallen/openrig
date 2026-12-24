// workspaces-8d24v (review-373 F1): a Codex seat restarts while another process holds the state file that names its rollout. A look that got no
// answer proves nothing: a prompt the conversation lost must not stay on record as seen.
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { codexSeatGate } from "../src/adapters/codex-seat-gate.js";
import { HookSeenStore, seatGateFolder, seatGateRoot } from "../src/adapters/hook-seen-store.js";
import { seatMarkerKey } from "../src/adapters/seat-gate-marker.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { codexSeatHomePath } from "../src/domain/provider/ports.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { sessionName, type SessionName } from "../src/domain/session-name.js";
import { OPENRIG_HOME } from "../src/openrig-compat.js";
import { createDaemon } from "../src/startup.js";
import { createHash } from "node:crypto";
import { must } from "./helpers/must.js";
import { restoreDaemonFixtureEnvironment } from "./helpers/restore-daemon-fixture-env.js";

const SEAT = sessionName("dev-codex@held-state");
const MARKER = { id: "m1", nonce: "a".repeat(32) };
const PROMPT = JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: ["hello", "", "[openrig-msg " + seatMarkerKey(MARKER) + "]"].join("\n") }] } }) + "\n";
const HOLD = "const D=require(process.argv[1]);const d=new D(process.argv[2]);d.exec('BEGIN EXCLUSIVE');process.stdout.write('held');setTimeout(()=>{d.exec('ROLLBACK');d.close();},Number(process.argv[3]));";

describe("a Codex seat restarted while its state file is held", () => {
  const saved: Record<string, string | undefined> = {};
  let scratch: string, state: string, rollout: string;
  let thread = "", restarts = 0;
  let openDb: Database.Database | undefined;
  let reconcile: ((seat: SessionName, threadId: string | null) => Promise<void>) | undefined;
  const store = () => new HookSeenStore(seatGateRoot(OPENRIG_HOME), systemClock);
  const gate = () => codexSeatGate({ store: store(), nonceOf: () => MARKER.nonce, rolloutPathOf: () => rollout, clock: systemClock });

  beforeAll(async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "held-state-"));
    for (const key of ["OPENRIG_DB", "OPENRIG_URL", "OPENRIG_PORT", "OPENRIG_NO_KERNEL"]) saved[key] = process.env[key];
    process.env["OPENRIG_DB"] = path.join(scratch, "held.sqlite");
    delete process.env["OPENRIG_URL"];
    delete process.env["OPENRIG_PORT"];
    process.env["OPENRIG_NO_KERNEL"] = "1";
    openDb = (await createDaemon({ tmuxExec: () => Promise.resolve(""), dbPath: process.env["OPENRIG_DB"], onCodexReconcileReady: (ready) => { reconcile = ready; } })).db;
    const home = codexSeatHomePath(OPENRIG_HOME, SEAT);
    fs.mkdirSync(home, { recursive: true });
    state = path.join(home, "state_5.sqlite");
    rollout = path.join(home, "rollout.jsonl");
    const db = new Database(state);
    try { db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)"); } finally { db.close(); }
  }, 60_000);
  afterAll(() => {
    openDb?.close();
    restoreDaemonFixtureEnvironment(new Map(Object.entries(saved)));
    fs.rmSync(scratch, { recursive: true, force: true });  // what is under OPENRIG_HOME goes with the fixture home of the run
  });
  beforeEach(() => {
    // A thread of its own for each: one found before is answered without the file.
    thread = "thread-" + String(++restarts);
    const db = new Database(state);
    try { db.prepare("INSERT INTO threads VALUES (?, ?)").run(thread, rollout); } finally { db.close(); }
    const dir = path.join(seatGateRoot(OPENRIG_HOME), seatGateFolder(SEAT));
    fs.mkdirSync(path.join(dir, "seen"), { recursive: true });
    fs.writeFileSync(path.join(dir, "gate.json"), JSON.stringify({ version: 3 }));
    fs.writeFileSync(path.join(dir, "seen", createHash("sha256").update(seatMarkerKey(MARKER)).digest("hex")),
      JSON.stringify({ ...MARKER, recordedAt: "2031-06-01T00:00:00.000Z", via: "hook", agentPid: null, transcriptPath: null, durable: false }));
  });
  /** Restarts the seat while another process holds the state file for half a second. */
  async function restartWhileHeld(): Promise<void> {
    const child = spawn(process.execPath, ["-e", HOLD, createRequire(import.meta.url).resolve("better-sqlite3"), state, "500"], { stdio: ["ignore", "pipe", "inherit"] });
    const exited = once(child, "exit");
    try {
      await once(child.stdout, "data");
      const restarted = must(reconcile)(SEAT, thread);
      expect(store().list(SEAT)).toMatchObject([{ unsettledIn: thread }]);  // and the gate does not say seen meanwhile
      await restarted;
    } finally { await exited; }
  }

  it("a prompt the conversation lost is not seen afterwards", async () => {
    fs.writeFileSync(rollout, "");
    await restartWhileHeld();
    expect((await gate().lookup(SEAT, messageId(MARKER.id))).kind).toBe("not_seen");
  });
  it("control: a prompt the conversation holds is seen afterwards, for good", async () => {
    fs.writeFileSync(rollout, PROMPT);
    await restartWhileHeld();
    expect((await gate().lookup(SEAT, messageId(MARKER.id))).kind).toBe("seen");
    expect(store().list(SEAT).map((record) => record.durable)).toEqual([true]);
  });
});
