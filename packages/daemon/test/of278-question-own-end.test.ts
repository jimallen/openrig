import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
// workspaces-o9o.56 (OF-278): a question to the human is answered only by the end of ITS OWN AskUserQuestion call.
//
// Before: any AskUserQuestion PostToolUse settled every open question of the seat, so a late end of an EARLIER question (the relay
// runs PostToolUse in the background) marked a NEWER one answered_human, and the daemon then never auto-answered it.
//
// Measured on Claude Code 2.1.325 (interactive, two AskUserQuestion calls in one turn, a hook dumping stdin): the PermissionRequest that
// opens the dialog carries no tool_use_id, and tool_input.questions is the same on PreToolUse, PermissionRequest and PostToolUse
// (PostToolUse adds `answers`, and `annotations` when a human answered). So a question is tied to its own end by the content of its
// questions. Two IDENTICAL questions open at once cannot be told apart that way (their async ends land in either order), so that case
// fails closed: the end settles neither and the waiting ones are held (verify-qa review of 00eb2e90d). Every hook below is built by the REAL scripts (activity-relay.cjs, question-wait.cjs) and goes through the REAL routes,
// on a 2031 clock far from wall clock.
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { setContextValue } from "./helpers/context.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { activityRoutes } from "../src/routes/activity.js";
import { SqliteSeatQuestionStore } from "../src/adapters/seat-question-store.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { SeatQuestionService, activityBackedPorts, questionKeyOf, settleQuestionsOnActivity, type SeatQuestionState } from "../src/domain/seat-question-policy.js";
import { instantOf } from "../src/domain/time-values.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

const require = createRequire(import.meta.url);
const relay = require("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs") as {
  buildOpenRigPayload(p: Record<string, unknown>, env: Record<string, string>, now: () => Date): Record<string, unknown> | null;
  questionKeyOf(toolInput: unknown): string | null;
};
const questionHook = require("../assets/plugins/openrig-core/hooks/scripts/question-wait.cjs") as {
  buildRequest(p: Record<string, unknown>, env: Record<string, string>, requestId: string, askedAtMs: number): Record<string, unknown> | null;
};

const T0 = Date.parse("2031-03-04T10:00:00.000Z");
const MIN = 60_000;
const TOKEN = "hook-token-" + "o9o56";

type Questions = { question: string; header: string; options: { label: string; description: string }[]; multiSelect: boolean }[];
const ask = (question: string, header: string, recommended: string, other: string): Questions => [{
  question, header, multiSelect: false,
  options: [{ label: `${recommended} (Recommended)`, description: `${recommended} it is` }, { label: other, description: `${other} instead` }],
}];
const COLOUR = ask("Pick a colour", "Colour", "Red", "Blue");
const SIZE = ask("Pick a size", "Size", "Small", "Large");

describe("OF-278 a question is settled only by the end of its own AskUserQuestion call (workspaces-o9o.56)", () => {
  let db: Database.Database;
  let clock: number;
  let app: Hono;
  let questions: SqliteSeatQuestionStore;
  let env: Record<string, string>;
  let nodeId: string;
  const sessionName = "dev-impl@qrig";
  const promptId = "prompt-o9o56-0001";

  /** What Claude Code hands a hook (fields as measured on 2.1.325). */
  const provider = (hookEvent: string, input: Questions | null, extra: Record<string, unknown> = {}) => ({
    hook_event_name: hookEvent, session_id: "claude-session-o9o56", prompt_id: promptId, permission_mode: "auto", cwd: "/work",
    ...(input ? { tool_name: "AskUserQuestion", tool_input: { questions: input, ...(extra["answers"] ? { answers: extra["answers"] } : {}) } } : {}),
    ...extra,
  });
  /** The seat's relay posts this hook now, as it would when it runs. */
  async function relayed(p: Record<string, unknown>): Promise<void> {
    const body = relay.buildOpenRigPayload(p, env, () => new Date(clock));
    expect(body, "the relay posts this hook").not.toBeNull();
    const res = await app.request("/api/activity/hooks", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
    expect(res.status).toBe(200);
  }
  /** One long-poll of the seat's question-wait hook, under its own request id. */
  async function poll(requestId: string, input: Questions, askedAtMs: number): Promise<{ action: string; why?: string; updatedInput?: Record<string, unknown> }> {
    const body = questionHook.buildRequest(provider("PermissionRequest", input), env, requestId, askedAtMs);
    const res = await app.request("/api/activity/question-wait", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
    expect(res.status).toBe(200);
    return await res.json() as { action: string; why?: string };
  }
  /** The dialog opens: Claude fires PermissionRequest (relayed synchronously) and the question-wait hook asks the daemon. */
  async function opens(requestId: string, input: Questions, callId: string) {
    await relayed(provider("PreToolUse", input, { tool_use_id: callId }));
    await relayed(provider("PermissionRequest", input));
    const askedAtMs = clock;
    expect((await poll(requestId, input, askedAtMs)).action).toBe("wait");
    return { requestId, input, askedAtMs, rowId: SeatQuestionService.rowId(mintNodeId(nodeId), requestId) };
  }
  /** The call ends: its PostToolUse carries the answers in tool_input, as measured. */
  const ends = (input: Questions, callId: string, answers: Record<string, string>, event = "PostToolUse") =>
    relayed(provider(event, input, { tool_use_id: callId, answers, tool_response: { answers } }));
  const state = (rowId: string): SeatQuestionState | undefined => questions.get(rowId)?.state;

  beforeEach(() => {
    clock = T0;
    db = createFullTestDb();
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db)); const sessions = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigs.createRig("qrig");
    const node = rigs.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" }); nodeId = node.id;
    const session = sessions.registerSession(node.id, mintSessionName(sessionName)); forceSessionStatus(sessions, session.id, "running");
    env = { OPENRIG_SESSION_NAME: sessionName, OPENRIG_RUNTIME: "claude-code", OPENRIG_OCCUPANT_GENERATION: "gen-1" };
    questions = new SqliteSeatQuestionStore(db);
    // The daemon's own wiring (startup.ts): every recorded activity is offered to the question store.
    const activity = new AgentActivityStore({ sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus: new EventBus(new SqliteRigEventLog(db)), clock: c5ClockFromDate(() => new Date(clock)), onActivityRecorded: settleQuestionsOnActivity(questions, c1SystemClock) });
    const service = new SeatQuestionService({
      store: questions, clock: { now: () => instantOf(new Date(clock)) }, monotonicClock: { nowMs: () => clock }, sleep: (ms) => { clock += ms; return Promise.resolve(); }, chunkMs: 1_000,
      resolveSeat: (i) => activity.resolveSession(i), ...activityBackedPorts(activity),
      emit: () => { return; }, tell: async () => { await Promise.resolve(); }, howToOverride: (seat) => `rig send ${seat}`,
    });
    app = new Hono();
    app.use("*", async (c, next) => {
      setContextValue(c, "agentActivityStore", activity);
      setContextValue(c, "activityHookToken", TOKEN);
      setContextValue(c, "seatQuestions", service);
      await next();
    });
    app.route("/api/activity", activityRoutes);
  });
  afterEach(() => db.close());

  it("RED: a late end of an earlier question leaves the newer one waiting (it was marked answered_human)", async () => {
    await relayed(provider("UserPromptSubmit", null));
    const a = await opens("req-colour-0001", COLOUR, "toolu_colour_0001");
    clock += MIN;                                         // the human answers A; A's PostToolUse is queued in the background
    const b = await opens("req-size-00001", SIZE, "toolu_size_00001");   // the model asks follow-up B in the same turn
    clock += 2_000;
    await ends(COLOUR, "toolu_colour_0001", { "Pick a colour": "Blue" });   // A's end lands only now
    expect(state(a.rowId)).toBe("answered_human");
    expect(state(b.rowId), "B was answered by nobody").toBe("waiting");
    expect((await poll(b.requestId, SIZE, b.askedAtMs)).action, "B's hook keeps waiting for its answer").toBe("wait");
  });

  // workspaces-o9o.59 with o9o.56, end to end: verify-qa's round-3 order (B's dialog reported before B's own start), A's end landing late. The
  // store keeps B waiting (o9o.56) and the posture still reads B as asked (o9o.59), so after the rig's wait B gets its Recommended answer.
  for (const bStart of ["never seen", "seen late"] as const) {
    it(`a follow-up question asked before its own start is seen (B's start ${bStart}) is still auto-answered after A's late end`, async () => {
      await relayed(provider("UserPromptSubmit", null));
      const a = await opens("req-colour-0001", COLOUR, "toolu_colour_0001");
      clock += MIN;                                          // the human answers A; A's PostToolUse is queued in the background
      await relayed(provider("PermissionRequest", SIZE));    // follow-up B: its dialog, before its own (async) start
      const bAskedAtMs = clock;
      expect((await poll("req-size-00001", SIZE, bAskedAtMs)).action).toBe("wait");
      clock += 2_000;
      await ends(COLOUR, "toolu_colour_0001", { "Pick a colour": "Blue" });   // A's end lands only now
      if (bStart === "seen late") await relayed(provider("PreToolUse", SIZE, { tool_use_id: "toolu_size_00001" }));
      const b = SeatQuestionService.rowId(mintNodeId(nodeId), "req-size-00001");
      expect([state(a.rowId), state(b)]).toEqual(["answered_human", "waiting"]);
      clock = bAskedAtMs + 15 * MIN;                         // the rig's wait (the default) has passed with B unanswered
      const reply = await poll("req-size-00001", SIZE, bAskedAtMs);
      expect(reply.action, `B auto-answered (${reply.why ?? ""})`).toBe("answer");
      expect(reply.updatedInput?.["answers"]).toEqual({ "Pick a size": "Small (Recommended)" });
      expect(state(b)).toBe("answered_auto");
    });
  }

  // verify-qa2 review of b285a5a5d, through the real service. Between A and B the turn runs a Bash call that needs approval, so the seat's
  // newest word is a permission prompt, not a question. B's relayed PermissionRequest is lost; B's question-wait hook finds the seat not asking
  // and the hold records B itself. A's end then lands late. Counted by source, A's relay record and B's hold record were one ask and A's end
  // masked B (no auto-answer); counted by question they are two.
  it("the hold records B itself (B's relay report lost) and A's end lands after it: B is still on record as asking and is auto-answered", async () => {
    await relayed(provider("UserPromptSubmit", null));
    const a = await opens("req-colour-0001", COLOUR, "toolu_colour_0001");
    clock += MIN;                                          // A answered; its end is queued in the background
    await relayed(provider("PreToolUse", null, { tool_name: "Bash", tool_use_id: "toolu_bash_0001" }));
    await relayed(provider("Notification", null, { notification_type: "permission_prompt" }));   // Bash needs approval
    clock += 5_000;
    await relayed(provider("PostToolUse", null, { tool_name: "Bash", tool_use_id: "toolu_bash_0001" }));   // approved and ran
    clock += 1_000;
    const bAskedAtMs = clock;                              // B's dialog opens; its relayed PermissionRequest never arrives
    expect((await poll("req-size-00001", SIZE, bAskedAtMs)).action).toBe("wait");   // the hold records B
    clock += 2_000;
    await ends(COLOUR, "toolu_colour_0001", { "Pick a colour": "Blue" });   // A's late end, after the hold's record of B
    const b = SeatQuestionService.rowId(mintNodeId(nodeId), "req-size-00001");
    expect([state(a.rowId), state(b)]).toEqual(["answered_human", "waiting"]);
    clock = bAskedAtMs + 15 * MIN;
    const reply = await poll("req-size-00001", SIZE, bAskedAtMs);
    expect(reply.action, `B auto-answered (${reply.why ?? ""})`).toBe("answer");
    expect(state(b)).toBe("answered_auto");
  });

  it("a question's own end still settles it: answered_human, and the hook gets none", async () => {
    await relayed(provider("UserPromptSubmit", null));
    const b = await opens("req-size-00001", SIZE, "toolu_size_00001");
    clock += MIN;
    await ends(SIZE, "toolu_size_00001", { "Pick a size": "Large" });
    expect(state(b.rowId)).toBe("answered_human");
    expect(await poll(b.requestId, SIZE, b.askedAtMs)).toEqual({ ok: true, action: "none", why: "the question is answered_human" });
  });

  it("a failed end (PostToolUseFailure) of a question settles that question only", async () => {
    await relayed(provider("UserPromptSubmit", null));
    const a = await opens("req-colour-0001", COLOUR, "toolu_colour_0001");
    const b = await opens("req-size-00001", SIZE, "toolu_size_00001");
    await ends(COLOUR, "toolu_colour_0001", {}, "PostToolUseFailure");
    expect([state(a.rowId), state(b.rowId)]).toEqual(["answered_human", "waiting"]);
  });

  it("the same question asked twice, the FIRST's end lands first: still ambiguous, it settles neither (both held)", async () => {
    await relayed(provider("UserPromptSubmit", null));
    const first = await opens("req-colour-0001", COLOUR, "toolu_colour_0001");
    clock += MIN;
    const again = await opens("req-colour-0002", COLOUR, "toolu_colour_0002");
    await ends(COLOUR, "toolu_colour_0001", { "Pick a colour": "Blue" });
    expect([state(first.rowId), state(again.rowId)]).toEqual(["held", "held"]);
  });

  it("the same question asked again AFTER the first was settled is not ambiguous: its own end settles it", async () => {
    await relayed(provider("UserPromptSubmit", null));
    const first = await opens("req-colour-0001", COLOUR, "toolu_colour_0001");
    await ends(COLOUR, "toolu_colour_0001", { "Pick a colour": "Blue" });
    clock += MIN;
    const again = await opens("req-colour-0002", COLOUR, "toolu_colour_0002");
    await ends(COLOUR, "toolu_colour_0002", { "Pick a colour": "Red (Recommended)" });
    expect([state(first.rowId), state(again.rowId)]).toEqual(["answered_human", "answered_human"]);
  });

  // verify-qa FAIL of 00eb2e90d (finding 1): the async ends of two IDENTICAL questions can land in either order, so the digest cannot say whose
  // end it is. Ambiguity fails closed: that end settles neither, and neither is auto-answered or confirmed by it.
  it("RED (review F1): two identical questions open, the SECOND's end lands first: it settles neither, and neither is auto-answered", async () => {
    await relayed(provider("UserPromptSubmit", null));
    const first = await opens("req-colour-0001", COLOUR, "toolu_colour_0001");
    clock += MIN;
    const second = await opens("req-colour-0002", COLOUR, "toolu_colour_0002");
    await ends(COLOUR, "toolu_colour_0002", { "Pick a colour": "Blue" });   // the second call's end, first to arrive
    expect([state(first.rowId), state(second.rowId)]).toEqual(["held", "held"]);
    expect(questions.get(second.rowId)?.note).toMatch(/^ambiguous/);
    clock = second.askedAtMs + 15 * MIN;                                   // past the rig's wait for both
    for (const q of [first, second]) expect((await poll(q.requestId, COLOUR, q.askedAtMs)).action).toBe("none");
    await ends(COLOUR, "toolu_colour_0001", { "Pick a colour": "Red (Recommended)" });
    expect([state(first.rowId), state(second.rowId)]).toEqual(["held", "held"]);
    await relayed(provider("Stop", null));                                 // the end of the turn abandons them, as before
    expect([state(first.rowId), state(second.rowId)]).toEqual(["abandoned", "abandoned"]);
  });

  it("RED (review F1): A auto-answered, identical B waiting, B's human end lands first: A is NOT confirmed and B is NOT auto-answered", async () => {
    await relayed(provider("UserPromptSubmit", null));
    const a = await opens("req-colour-0001", COLOUR, "toolu_colour_0001");
    expect(questions.claimAutoAnswer(a.rowId, instantOf(new Date(clock)), { "Pick a colour": "Red (Recommended)" })).toBe(true);
    clock += MIN;
    const b = await opens("req-colour-0002", COLOUR, "toolu_colour_0002");
    await ends(COLOUR, "toolu_colour_0002", { "Pick a colour": "Blue" });   // B's human answer, first to arrive
    expect([state(a.rowId), state(b.rowId)]).toEqual(["answered_auto", "held"]);
    clock = b.askedAtMs + 15 * MIN;
    expect((await poll(b.requestId, COLOUR, b.askedAtMs)).action).toBe("none");
  });

  it("RED (review F2): the same questions with their keys in another order are the same question: its end settles it", async () => {
    await relayed(provider("UserPromptSubmit", null));
    const a = await opens("req-colour-0001", COLOUR, "toolu_colour_0001");
    const reordered = COLOUR.map((q) => ({ multiSelect: q.multiSelect, options: q.options.map((o) => ({ description: o.description, label: o.label })), header: q.header, question: q.question }));
    await ends(reordered, "toolu_colour_0001", { "Pick a colour": "Blue" });
    expect(state(a.rowId)).toBe("answered_human");
  });

  it("an answer the daemon sent is confirmed by its own call's end, not by an earlier question's late end", async () => {
    await relayed(provider("UserPromptSubmit", null));
    const a = await opens("req-colour-0001", COLOUR, "toolu_colour_0001");
    const b = await opens("req-size-00001", SIZE, "toolu_size_00001");
    expect(questions.claimAutoAnswer(b.rowId, instantOf(new Date(clock)), { "Pick a size": "Small (Recommended)" })).toBe(true);
    await ends(COLOUR, "toolu_colour_0001", { "Pick a colour": "Blue" });
    expect([state(a.rowId), state(b.rowId)]).toEqual(["answered_human", "answered_auto"]);
    await ends(SIZE, "toolu_size_00001", { "Pick a size": "Small (Recommended)" });
    expect(state(b.rowId)).toBe("confirmed_auto");
  });

  it("a question with no safe answer (held) is settled by its own end only", async () => {
    await relayed(provider("UserPromptSubmit", null));
    const noPick: Questions = [{ question: "Which one?", header: "Pick", multiSelect: false, options: [{ label: "This", description: "a" }, { label: "That", description: "b" }] }];
    await relayed(provider("PermissionRequest", noPick));
    expect((await poll("req-held-00001", noPick, clock)).action).toBe("none");
    const held = SeatQuestionService.rowId(mintNodeId(nodeId), "req-held-00001");
    expect(state(held)).toBe("held");
    await ends(COLOUR, "toolu_colour_0001", { "Pick a colour": "Blue" });
    expect(state(held)).toBe("held");
    await ends(noPick, "toolu_held_00001", { "Which one?": "That" });
    expect(state(held)).toBe("answered_human");
  });

  it("the end of the turn still settles every open question (Stop abandons what waited)", async () => {
    await relayed(provider("UserPromptSubmit", null));
    const a = await opens("req-colour-0001", COLOUR, "toolu_colour_0001");
    const b = await opens("req-size-00001", SIZE, "toolu_size_00001");
    await relayed(provider("Stop", null));
    expect([state(a.rowId), state(b.rowId)]).toEqual(["abandoned", "abandoned"]);
  });

  it("an end from a relay copy that names no questions (a seat not yet relaunched) keeps the old rule: it settles every open question", async () => {
    await relayed(provider("UserPromptSubmit", null));
    const a = await opens("req-colour-0001", COLOUR, "toolu_colour_0001");
    const b = await opens("req-size-00001", SIZE, "toolu_size_00001");
    // The relay as shipped before this change: hookEvent and subtype only.
    const res = await app.request("/api/activity/hooks", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ sessionName, runtime: "claude-code", generation: "gen-1", hookEvent: "PostToolUse", subtype: "AskUserQuestion", occurredAt: new Date(clock).toISOString() }) });
    expect(res.status).toBe(200);
    expect([state(a.rowId), state(b.rowId)]).toEqual(["answered_human", "answered_human"]);
  });
});

describe("the question digest: the relay's and the daemon's are one function (workspaces-o9o.56)", () => {
  const corpus: unknown[] = [
    { questions: COLOUR }, { questions: SIZE }, { questions: [...COLOUR, ...SIZE] }, { questions: COLOUR, answers: { "Pick a colour": "Blue" } },
    { questions: [{ question: "Ünïcode — “quotes” and \\ backslash\nnewline?", header: "U", multiSelect: true, options: [{ label: "ja (Recommended)", description: "日本" }] }] },
    { questions: [] }, { questions: "not a list" }, {}, null, "text", 7,
  ];
  it("gives the same key on every input, null where there are no questions", () => {
    for (const input of corpus) expect(relay.questionKeyOf(input), JSON.stringify(input)).toBe(questionKeyOf(input));
    expect(corpus.map((i) => questionKeyOf(i) === null)).toEqual([false, false, false, false, false, true, true, true, true, true, true]);
  });
  it("RED (review F2): is blind to the order of keys, at every depth, in the relay and in the daemon", () => {
    const plain = { questions: [{ question: "Q?", header: "H", multiSelect: false, options: [{ label: "A (Recommended)", description: "a" }] }] };
    const shuffled = { questions: [{ options: [{ description: "a", label: "A (Recommended)" }], multiSelect: false, header: "H", question: "Q?" }] };
    expect(questionKeyOf(shuffled)).toBe(questionKeyOf(plain));
    expect(relay.questionKeyOf(shuffled)).toBe(relay.questionKeyOf(plain));
    expect(relay.questionKeyOf(shuffled)).toBe(questionKeyOf(plain));
    // Order inside a list is the question's own (which option is first): it still tells questions apart.
    const swapped = { questions: [{ ...must(plain.questions[0]), options: [{ label: "B", description: "b" }, ...must(plain.questions[0]).options] }] };
    const other = { questions: [{ ...must(plain.questions[0]), options: [...must(plain.questions[0]).options, { label: "B", description: "b" }] }] };
    expect(questionKeyOf(swapped)).not.toBe(questionKeyOf(other));
  });
  it("ignores the answers an end adds, and tells different questions apart", () => {
    expect(questionKeyOf({ questions: COLOUR, answers: { "Pick a colour": "Blue" }, annotations: {} })).toBe(questionKeyOf({ questions: COLOUR }));
    expect(questionKeyOf({ questions: COLOUR })).not.toBe(questionKeyOf({ questions: SIZE }));
    expect(questionKeyOf({ questions: COLOUR })).toMatch(/^[0-9a-f]{32}$/);
  });
  it("is sent on an AskUserQuestion end and on the PermissionRequest that opens its dialog (workspaces-o9o.59), and nowhere else", () => {
    const env = { OPENRIG_SESSION_NAME: "s@r", OPENRIG_RUNTIME: "claude-code" };
    const at = () => new Date(T0);
    const key = (p: Record<string, unknown>) => relay.buildOpenRigPayload(p, env, at)?.["questionKey"];
    const input = { questions: COLOUR, answers: { "Pick a colour": "Blue" } };
    expect(key({ hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", tool_input: input })).toBe(questionKeyOf(input));
    expect(key({ hook_event_name: "PostToolUseFailure", tool_name: "AskUserQuestion", tool_input: input })).toBe(questionKeyOf(input));
    expect(key({ hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", tool_input: input })).toBe(questionKeyOf(input));
    expect(key({ hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_input: input })).toBeUndefined();
    expect(key({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: input })).toBeUndefined();
    expect(key({ hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", tool_input: { questions: [] } })).toBeUndefined();
  });
});
