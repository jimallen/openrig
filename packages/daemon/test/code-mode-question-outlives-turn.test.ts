import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
// workspaces-0k8: in Code Mode a question to the human is asked FROM CODE, and it can outlive the turn that asked it.
//
// Measured in o9o.122's private trial (report .workspaces/build-impl2/o9o122/o9o.122-pass2-report.md, P6-P8; OpenRig 0.6.10, Claude Code
// 2.1.328): in a Code Mode conversation the model's only tools are REPL, Poll and advisor, so AskUserQuestion runs from code (its tool_use_id
// is `repl_...`). The seat started background code (`await Bash({ command: "sleep 60 && echo BGDONE" })`), then asked a question from code.
// When the background code ended, the model replied and the turn STOPPED while the dialog stayed open ("1 background task still running").
// The daemon took that Stop as the end of the question and settled it `abandoned`, so the rig's wait never answered it (due 10:59:01, still
// open at 11:01:34). Control: a plain seat, same sequence, was auto-answered on time (the background Bash did not end its turn).
//
// Every hook below is built by the REAL scripts (activity-relay.cjs, question-wait.cjs) and goes through the REAL routes, as
// of278-question-own-end.test.ts does, on a 2031 clock far from wall clock.
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { createFullTestDb } from "./helpers/test-app.js";
import { activityRoutes } from "../src/routes/activity.js";
import { SqliteSeatQuestionStore } from "../src/adapters/seat-question-store.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SeatQuestionService, activityBackedPorts, settleQuestionsOnActivity, type SeatQuestionState } from "../src/domain/seat-question-policy.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { instantOf } from "../src/domain/time-values.js";

const require = createRequire(import.meta.url);
const relay = require("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs") as {
  buildOpenRigPayload(p: Record<string, unknown>, env: Record<string, string>, now: () => Date): Record<string, unknown> | null;
};
const questionHook = require("../assets/plugins/openrig-core/hooks/scripts/question-wait.cjs") as {
  buildRequest(p: Record<string, unknown>, env: Record<string, string>, requestId: string, askedAtMs: number): Record<string, unknown> | null;
};

const T0 = Date.parse("2031-05-06T10:00:00.000Z");
const MIN = 60_000;
const TOKEN = "hook-token-" + "0k8";
const REQUEST = "req-second-colour-01";

/** The context the activity routes read, typed, so the test sets it with no cast. */
interface RouteEnv { Variables: { agentActivityStore: AgentActivityStore; activityHookToken: string; seatQuestions: SeatQuestionService } }

type Questions = { question: string; header: string; options: { label: string; description: string }[]; multiSelect: boolean }[];
/** The trial's second question, as the seat's code asked it. */
const SECOND_COLOUR: Questions = [{
  question: "Second colour?", header: "Colour", multiSelect: false,
  options: [{ label: "green (Recommended)", description: "Green" }, { label: "yellow", description: "Yellow" }],
}];

for (const mode of ["code", "plain"] as const) {
  describe(`workspaces-0k8: a question to the human on a ${mode === "code" ? "Code Mode" : "plain (control)"} seat, across the end of the turn`, () => {
    let db: Database.Database;
    let clock: number;
    let app: Hono<RouteEnv>;
    let questions: SqliteSeatQuestionStore;
    let env: Record<string, string>;
    let nodeId: string;
    const sessionName = "dev-cm@cm-trial";

    /** What Claude Code hands a hook. In Code Mode the AskUserQuestion and Bash calls carry `repl_` ids (they run from code). */
    const provider = (hookEvent: string, tool: { name: string; id?: string; input?: unknown } | null, extra: Record<string, unknown> = {}) => ({
      hook_event_name: hookEvent, session_id: "claude-session-0k8", prompt_id: "prompt-0k8-0001", permission_mode: "bypassPermissions", cwd: "/work",
      ...(tool ? { tool_name: tool.name, tool_input: tool.input ?? {}, ...(tool.id ? { tool_use_id: tool.id } : {}) } : {}),
      ...extra,
    });
    async function relayed(p: Record<string, unknown>): Promise<void> {
      const body = relay.buildOpenRigPayload(p, env, () => new Date(clock));
      expect(body, "the relay posts this hook").not.toBeNull();
      const res = await app.request("/api/activity/hooks", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
      expect(res.status).toBe(200);
    }
    /** One long-poll of the seat's question-wait hook (the dialog's PermissionRequest hook, which polls while the dialog is open). */
    async function poll(askedAtMs: number): Promise<{ action: string; why?: string; updatedInput?: Record<string, unknown> }> {
      const body = questionHook.buildRequest(provider("PermissionRequest", { name: "AskUserQuestion", input: { questions: SECOND_COLOUR } }), env, REQUEST, askedAtMs);
      const res = await app.request("/api/activity/question-wait", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
      expect(res.status).toBe(200);
      return await res.json() as { action: string; why?: string };
    }
    const id = (n: string) => (mode === "code" ? `repl_${n}` : `toolu_${n}`);
    const ASK = { name: "AskUserQuestion", id: id("ask-0002"), input: { questions: SECOND_COLOUR } };
    const BG = { name: "Bash", id: id("bash-bg-01"), input: { command: "sleep 60 && echo BGDONE", ...(mode === "plain" ? { run_in_background: true } : {}) } };
    const state = (): SeatQuestionState | undefined => questions.get(SeatQuestionService.rowId(mintNodeId(nodeId), REQUEST))?.state;

    /** The trial's sequence up to the open dialog: a typed prompt, background work started, the question asked, its hook polling. */
    async function asksWhileBackgroundRuns(): Promise<number> {
      await relayed(provider("UserPromptSubmit", null, { prompt: "Tooling test, second try." }));
      if (mode === "code") await relayed(provider("PreToolUse", { name: "REPL", id: "toolu_repl_0006", input: { code: "await Bash({ command: \"sleep 60 && echo BGDONE\" })" } }));
      await relayed(provider("PreToolUse", BG));
      if (mode === "code") await relayed(provider("PreToolUse", { name: "REPL", id: "toolu_repl_0007", input: { code: "await tools.AskUserQuestion({...})" } }));
      await relayed(provider("PreToolUse", ASK));
      await relayed(provider("PermissionRequest", { name: "AskUserQuestion", input: { questions: SECOND_COLOUR } }));
      const askedAtMs = clock;
      expect((await poll(askedAtMs)).action).toBe("wait");
      expect(state()).toBe("waiting");
      return askedAtMs;
    }
    /** The background work ends while the dialog is open. In Code Mode the model then replies and the turn stops (measured); a plain seat's
     *  background Bash ends without ending the turn (measured), so the control gets the same Stop only to show what a Stop does there. */
    async function backgroundEndsAndTurnStops(): Promise<void> {
      clock += MIN;
      await relayed(provider("PostToolUse", BG));
      if (mode === "code") await relayed(provider("PostToolUse", { name: "REPL", id: "toolu_repl_0006", input: {} }));
      clock += 2_000;
      await relayed(provider("Stop", null));
    }

    beforeEach(() => {
      clock = T0;
      db = createFullTestDb();
      const rigs = new RigRepository(new SqliteRigRepositoryRecords(db)); const sessions = new SessionRegistry(new SqliteSessionRecords(db));
      const rig = rigs.createRig("cm-trial");
      const node = rigs.addNode(rig.id, mintLogicalId("dev.cm"), { runtime: "claude-code" }); nodeId = node.id;
      const session = sessions.registerSession(node.id, mintSessionName(sessionName)); forceSessionStatus(sessions, session.id, "running");
      if (mode === "code") new SqliteSessionRecords(db).recordCodeMode(session.id, true);
      env = { OPENRIG_SESSION_NAME: sessionName, OPENRIG_RUNTIME: "claude-code", OPENRIG_OCCUPANT_GENERATION: "gen-1" };
      questions = new SqliteSeatQuestionStore(db);
      const activity = new AgentActivityStore({ sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus: new EventBus(new SqliteRigEventLog(db)), clock: c5ClockFromDate(() => new Date(clock)), onActivityRecorded: settleQuestionsOnActivity(questions, c1SystemClock) });
      const service = new SeatQuestionService({
        store: questions, clock: { now: () => instantOf(new Date(clock)) }, monotonicClock: { nowMs: () => clock }, sleep: (ms) => { clock += ms; return Promise.resolve(); }, chunkMs: 1_000,
        resolveSeat: (i) => activity.resolveSession(i), ...activityBackedPorts(activity),
        emit: () => { return; }, tell: async () => { await Promise.resolve(); }, howToOverride: (seat) => `rig send ${seat}`,
      });
      // The context the routes read, typed, so the test sets it with no cast.
      app = new Hono<RouteEnv>();
      app.use("*", async (c, next) => {
        c.set("agentActivityStore", activity);
        c.set("activityHookToken", TOKEN);
        c.set("seatQuestions", service);
        await next();
      });
      app.route("/api/activity", activityRoutes);
    });
    afterEach(() => db.close());

    if (mode === "code") {
      it("RED (the trial): the turn stops under an open question asked from code; the question stays waiting and takes its Recommended answer when due", async () => {
        const askedAtMs = await asksWhileBackgroundRuns();
        await backgroundEndsAndTurnStops();
        expect(state(), "the dialog is still open: the turn's Stop does not end it").toBe("waiting");
        expect((await poll(askedAtMs)).action, "the hook keeps waiting").toBe("wait");
        clock = askedAtMs + 15 * MIN;                       // the rig's wait (the default) has passed with the question unanswered
        const reply = await poll(askedAtMs);
        expect(reply.action, `auto-answered (${reply.why ?? ""})`).toBe("answer");
        expect(reply.updatedInput?.["answers"]).toEqual({ "Second colour?": "green (Recommended)" });
        expect(state()).toBe("answered_auto");
        await relayed(provider("PostToolUse", { ...ASK, input: { questions: SECOND_COLOUR, answers: { "Second colour?": "green (Recommended)" } } }));
        expect(state(), "its own end lands: the answer was seen to land").toBe("confirmed_auto");
      });

      it("a typed prompt while the question from code is open does not end it", async () => {
        const askedAtMs = await asksWhileBackgroundRuns();
        await backgroundEndsAndTurnStops();
        clock += MIN;
        await relayed(provider("UserPromptSubmit", null, { prompt: "a message typed while the dialog is open" }));
        expect(state()).toBe("waiting");
        clock = askedAtMs + 15 * MIN;
        expect((await poll(askedAtMs)).action).toBe("answer");
      });

      it("the human's answer still settles it, by its own end (answered_human), and nothing is auto-answered after", async () => {
        const askedAtMs = await asksWhileBackgroundRuns();
        await backgroundEndsAndTurnStops();
        clock += MIN;
        await relayed(provider("PostToolUse", { ...ASK, input: { questions: SECOND_COLOUR, answers: { "Second colour?": "yellow" } } }));
        expect(state()).toBe("answered_human");
        clock = askedAtMs + 15 * MIN;
        expect((await poll(askedAtMs)).action).toBe("none");
      });

      for (const gone of ["SessionEnd", "SessionStart"] as const) {
        it(`${gone} still abandons it (the process that held the dialog is gone or new)`, async () => {
          const askedAtMs = await asksWhileBackgroundRuns();
          await backgroundEndsAndTurnStops();
          await relayed(provider(gone, null, gone === "SessionStart" ? { source: "resume" } : { reason: "other" }));
          expect(state()).toBe("abandoned");
          clock = askedAtMs + 15 * MIN;
          expect((await poll(askedAtMs)).action).toBe("none");
        });
      }
    } else {
      it("control: on a plain seat the turn's Stop still abandons an open question, as before", async () => {
        const askedAtMs = await asksWhileBackgroundRuns();
        await backgroundEndsAndTurnStops();
        expect(state()).toBe("abandoned");
        clock = askedAtMs + 15 * MIN;
        expect((await poll(askedAtMs)).action).toBe("none");
      });

      it("the NEWEST session decides: a seat whose earlier conversation ran in Code Mode, relaunched without it, abandons on Stop", async () => {
        // An older session of this seat was launched in Code Mode; the running one (registered after it) was not.
        const older = new SessionRegistry(new SqliteSessionRecords(db)).registerSession(mintNodeId(nodeId), mintSessionName(sessionName));
        new SqliteSessionRecords(db).recordCodeMode(older.id, true);
        db.prepare("UPDATE sessions SET id = ? WHERE id = ?").run(`00000000-${older.id}`, older.id);   // sorts first: it is the older row
        await asksWhileBackgroundRuns();
        await backgroundEndsAndTurnStops();
        expect(state()).toBe("abandoned");
      });

      it("control: on a plain seat a typed prompt still abandons an open question, as before", async () => {
        await asksWhileBackgroundRuns();
        clock += MIN;
        await relayed(provider("UserPromptSubmit", null, { prompt: "next" }));
        expect(state()).toBe("abandoned");
      });
    }
  });
}
