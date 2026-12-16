import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
// workspaces-o9o.31: the production wiring, through the real createDaemon. The unit and route rows inject the Codex open-call source
// themselves; this one fails if startup.ts stops building it, or stops handing it to the SessionTransport or to the server's deps.
//
// A real daemon (helpers/seat-posture-startup-daemon.ts, as for OF-267) on a database file and a PRIVATE hc core, with CODEX_HOME a temp
// folder holding a state_5.sqlite whose `threads` row names the seat's rollout, the way Codex records it. The seat's resume token is that
// thread; its rollout has a turn with one `exec` call and no output. Both of the daemon's own answers must name it.
//
// Runs on a host with `hc` only, like the OF-267 row. Not proven: a real Codex process (the rollout is written by the test, in the shape
// measured on this host's codex-cli 0.137-0.166 rollouts).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { hcTerminalName } from "../src/adapters/hc-seat.js";
import { HC, PrivateCore, until } from "./hc-private-core.js";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
const here = dirname(fileURLToPath(import.meta.url));
const CHILD = resolve(here, "helpers/seat-posture-startup-daemon.ts");
const SEAT = "cx1@o31-rig";
/** o9o.31 review FIX 1: a seat relaunched fresh. Its earlier session's token names the thread with the open exec; its current one has none yet. */
const FRESH_SEAT = "cx2@o31-rig";
const THREAD = "019a0000-0000-7000-8000-00000000o931";
/** workspaces-dnec: FRESH_SEAT's earlier thread, its own (two live seats never share a token), whose rollout is the same open exec. */
const FRESH_THREAD = "019a0000-0000-7000-8000-00000000o932";

interface Answers { viaTransport: { kind: string; tool: string | null; line: string } | null; viaRoute: { kind: string; tool: string | null } | null }

describe.skipIf(!HC)("a Codex seat's running tool, through the real createDaemon", () => {
  const core = new PrivateCore("o31");
  let dir: string;
  let db: string;
  let rigId: string;
  let codexHome: string;
  let fixtureNow: number;

  beforeAll(async () => {
    core.start();
    dir = mkdtempSync(join(core.root, "w-"));
    mkdirSync(join(dir, "h"), { recursive: true });
    codexHome = join(dir, "codex-home");
    mkdirSync(codexHome);
    // The open exec begins at 23:59:45Z and is evaluated after midnight.
    const now = Date.parse("2026-01-02T00:00:15.000Z");
    fixtureNow = now;
    const rollout = join(codexHome, "rollout-o9o31.jsonl");
    writeFileSync(rollout, [
      { timestamp: new Date(now - 90_000).toISOString(), type: "event_msg", payload: { type: "task_started" } },
      { timestamp: new Date(now - 30_000).toISOString(), type: "response_item", payload: { type: "custom_tool_call", call_id: "c1", name: "exec", status: "completed", input: "sleep 600" } },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");
    const state = new Database(join(codexHome, "state_5.sqlite"));
    state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, source TEXT)");
    state.prepare("INSERT INTO threads (id, rollout_path, source) VALUES (?, ?, 'cli')").run(THREAD, rollout);
    state.prepare("INSERT INTO threads (id, rollout_path, source) VALUES (?, ?, 'cli')").run(FRESH_THREAD, rollout);
    state.close();

    db = join(dir, "d.sqlite");
    const handle = createDb(db);
    migrate(handle, ALL_MIGRATIONS);
    const repo = new RigRepository(new SqliteRigRepositoryRecords(handle));
    const sessions = new SessionRegistry(new SqliteSessionRecords(handle));
    const rig = repo.createRig("o31-rig");
    rigId = rig.id;
    const store = new AgentActivityStore({ sessions: new SqliteAgentActivitySessions(handle, new SqliteSessionNameLookup(handle)), eventBus: new EventBus(new SqliteRigEventLog(handle)) });
    /** A running Codex seat on a live, silent terminal of the private core (as OF-267's row binds its seat), whose turn the relay opened. */
    const codexSeat = async (member: string, seat: string, tokens: (string | null)[]) => {
      const node = repo.addNode(rig.id, mintLogicalId(member), { role: "worker", runtime: "codex", cwd: dir });
      let current = null as ReturnType<typeof sessions.registerSession> | null;
      for (const [i, token] of tokens.entries()) {
        if (current) forceSessionStatus(sessions, current.id, "exited");
        current = sessions.registerSession(node.id, mintSessionName(seat), i === 0 ? "initial" : "fresh");
        if (token) expect(updateResumeToken(sessions, current.id, "codex", token, "operator")).toBe(true);
      }
      forceSessionStatus(sessions, current!.id, "running");
      const terminal = await core.client.call<{ id: string }>("terminal.run", {
        argv: ["/bin/sh", "-c", "sleep 600"], name: hcTerminalName(seat), labels: { "openrig.seat": seat }, no_parent: true, no_notify: true, outlive_parent: true, cwd: dir,
      });
      seedSeatBinding(sessions, node.id, { attachmentType: "hc", tmuxSession: seat, terminalAddress: terminal.id });
      const generation = sessions.currentOccupantTenure(node.id)!.generationUuid;
      expect(store.recordHookEvent({ sessionName: seat, runtime: "codex", hookEvent: "UserPromptSubmit", subtype: null, occurredAt: new Date(now - 90_000).toISOString(), generation }).ok).toBe(true);
    };
    await codexSeat("cx1", SEAT, [THREAD]);
    await codexSeat("cx2", FRESH_SEAT, [FRESH_THREAD, null]);
    handle.close();
  }, 60_000);
  afterAll(() => { core.stop(); });

  /** What the real daemon (transport and node list) answers about `seat`. */
  async function ask(seat: string, evaluationTime = fixtureNow): Promise<Answers> {
    const out = join(dir, `answers-${seat}-${String(evaluationTime)}.json`);
    const env: NodeJS.ProcessEnv = {
      ...core.env, PATH: `${dirname(HC)}:/usr/bin:/bin`, TMPDIR: join(core.root, "h"), OPENRIG_HOME: join(core.root, "h", "openrig"), OPENRIG_NO_KERNEL: "1",
      CODEX_HOME: codexHome, SPS_DB: db, SPS_OUT: out, SPS_SEAT: seat, SPS_RIG: rigId, SPS_FIXED_NOW: String(evaluationTime),
    };
    const stderr: string[] = [];
    const child = spawn(process.execPath, ["--import", "tsx", CHILD], { cwd: resolve(here, ".."), env, stdio: ["ignore", "ignore", "pipe"] });
    child.stderr?.on("data", (b: Buffer) => { stderr.push(b.toString()); if (stderr.length > 40) stderr.shift(); });
    try {
      await until(() => Promise.resolve(existsSync(out) || child.exitCode !== null), (done) => done, "the daemon's answers", 90_000);
      if (!existsSync(out)) throw new Error(`daemon died: ${stderr.join("").slice(0, 1500)}`);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    return JSON.parse(readFileSync(out, "utf8")) as Answers;
  }

  it("the daemon's own transport and node list name the open exec", async () => {
    const answers = await ask(SEAT);
    expect(answers.viaTransport, "startup hands the source to the SessionTransport").toMatchObject({ kind: "busy", tool: "exec" });
    expect(answers.viaTransport!.line).toBe("busy: running exec for 30 s (since 01-01 23:59Z)");
    expect(answers.viaRoute, "the node list route sees it through the server's context").toMatchObject({ kind: "busy", tool: "exec" });
  }, 120_000 * MAX_LOAD_SCALE);

  it("reports the same open exec without a date before midnight", async () => {
    const answers = await ask(SEAT, fixtureNow - 20_000);
    expect(answers.viaTransport, "startup hands the source to the SessionTransport").toMatchObject({ kind: "busy", tool: "exec" });
    expect(answers.viaTransport!.line).toBe("busy: running exec for 10 s (since 23:59Z)");
    expect(answers.viaRoute, "the node list route sees it through the server's context").toMatchObject({ kind: "busy", tool: "exec" });
  }, 120_000 * MAX_LOAD_SCALE);

  it("a seat relaunched fresh, its token not yet known, shows no earlier session's call", async () => {
    const answers = await ask(FRESH_SEAT);
    expect(answers.viaTransport).toMatchObject({ kind: "busy", tool: null });
    expect(answers.viaTransport!.line).toMatch(/^busy: turn running, last hook UserPromptSubmit /);
    expect(answers.viaRoute).toMatchObject({ kind: "busy", tool: null });
  }, 120_000 * MAX_LOAD_SCALE);
});
