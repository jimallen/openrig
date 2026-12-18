import { clockReading } from "./helpers/clock-reading.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { nodeStateFs } from "../src/adapters/node-slack-state-files.js";
import { InboundRouter, type SlackEvent } from "../src/domain/gateway/slack/inbound.js";
import { makeQueuePorts } from "../src/domain/gateway/slack/queue-access.js";
import { DeadLetterStore, SeenStore } from "../src/domain/gateway/slack/state-store.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { must } from "./helpers/must.js";

describe("Slack inbound evidence on external human routes", () => {
  let home: string;
  let db: ReturnType<typeof createDb>;
  let repo: ComposedQueueRepository;
  let router: InboundRouter;
  let destination: string;
  let failNextCreate: boolean;
  let onCreateFailure: (() => void) | undefined;
  let logs: string[];
  beforeEach(() => {
    logs = [];
    destination = "person@external";
    failNextCreate = false;
    onCreateFailure = undefined;
    home = mkdtempSync(join(tmpdir(), "slack-evidence-"));
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    // Test double for the pending external-human guard. Original writer still persists real rows.
    const create = repo.create.bind(repo);
    vi.spyOn(repo, "create").mockImplementation((input) => {
      if (failNextCreate) {
        failNextCreate = false;
        onCreateFailure?.();
        return Promise.reject(new Error("write failed"));
      }
      if (input.destinationSession.endsWith("@external") && (!input.summary?.trim() || !input.evidenceRef?.trim())) {
        return Promise.reject(new Error("human_route_fields_required"));
      }
      return create(input);
    });
    router = new InboundRouter({
      queue: makeQueuePorts(repo), seen: new SeenStore(join(home, "seen"), nodeStateFs, clockReading(() => new Date())),
      deadLetter: new DeadLetterStore<SlackEvent>(join(home, "dead"), nodeStateFs, clockReading(() => new Date())), destination: "person@external",
      resolveSender: () => ({ admitted: true, source: "sender@external" }),
      resolveRoute: () => ({ destination, correlationQitemId: qitemId("qitem-original") }),
      recordHumanAnswer: () => ({ status: "recorded", complete: true, answers: { choice: "yes" },
        questions: [{ id: "choice", question: "Proceed?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }] }),
      resolveHumanReply: () => Promise.resolve("resolved"),
      log: (message) => { logs.push(message); },
    });
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(home, { recursive: true, force: true }); });

  it("lands a message with the real channel and timestamp as evidence", async () => {
    const result = await router.route({ type: "message", user: "U1", text: "Please look", channel: "C1", ts: "100.1" });
    expect(result).toMatchObject({ landed: true });
    const row = must(repo.getById(must(result.qitemId)));
    expect(row.summary).toContain("Please look");
    expect(row.evidenceRef).toContain("C1");
    expect(row.evidenceRef).toContain("100.1");
  });

  it("keeps agent-addressed message metadata unchanged", async () => {
    destination = "worker@rig";
    const result = await router.route({ type: "message", user: "U1", text: "Please look", channel: "C1", ts: "100.3" });
    expect(result.landed).toBe(true);
    expect(repo.getById(must(result.qitemId))?.evidenceRef).toBeNull();
  });

  it.each([undefined, "", "  "])("marks unavailable channel %s instead of inventing one", async (channel) => {
    const result = await router.route({ type: "message", user: "U1", text: "Please look", ts: "100.2", channel });
    expect(result).toMatchObject({ landed: true });
    const row = must(repo.getById(must(result.qitemId)));
    expect(row.evidenceRef).toContain("100.2");
    expect(row.evidenceRef).toMatch(/channel.*unavailable/i);
    expect(row.body).toContain("Source: slack channel=(unavailable) user=U1 ts=100.2");
  });

  it.each([undefined, "", "  "])("names unavailable sender %s in the message source metadata", async (user) => {
    const result = await router.route({ type: "message", user, text: "Please look", channel: "C1", ts: "100.8" });
    expect(result.landed).toBe(true);
    expect(repo.getById(must(result.qitemId))?.body).toContain("Source: slack channel=C1 user=(unavailable) ts=100.8");
  });

  it.each([undefined, "", "  "])("does not create a message row when timestamp %s is absent", async (ts) => {
    const result = await router.route({ type: "message", user: "U1", text: "Please look", channel: "C1", ...(ts === undefined ? {} : { ts }) });
    expect(result).toMatchObject({ landed: false, disposition: "ignored", reason: "source_timestamp_unavailable" });
    expect(repo.list({ limit: 20 })).toHaveLength(0);
  });

  it("leaves no row on a write failure and retries the same message once", async () => {
    failNextCreate = true;
    const event = { type: "message", user: "U1", text: "Please look", channel: "C1", ts: "100.4" };
    expect((await router.route(event)).landed).toBe(false);
    expect(logs).toContain("dead-lettered ts=100.4 (attempt 1)");
    expect(repo.list({ limit: 20 })).toHaveLength(0);
    expect(await router.retryDeadLetters()).toEqual({ retried: 1, landed: 1 });
    expect(repo.list({ limit: 20 })).toHaveLength(1);
    expect(repo.list({ limit: 20 })[0]?.evidenceRef).toContain("100.4");
  });

  it("names a timestamp lost while a message create fails", async () => {
    const event: SlackEvent = { type: "message", user: "U1", text: "Please look", channel: "C1", ts: "100.9" };
    failNextCreate = true;
    onCreateFailure = () => { Reflect.deleteProperty(event, "ts"); };
    expect(await router.route(event)).toMatchObject({ landed: false, disposition: "dead-lettered", reason: "create_failed" });
    expect(logs).toContain("dead-lettered ts=(unavailable) (attempt 1)");
    expect(repo.list({ limit: 20 })).toHaveLength(0);
  });

  it("lands a completed button answer with its original decision as evidence", async () => {
    const result = await router.routeAction({ type: "block_actions", user: { id: "U1" }, channel: { id: "C1" },
      message: { ts: "100.0" }, actions: [{ block_id: "or-q:choice", action_id: "or-opt:yes" }] });
    expect(result).toMatchObject({ status: "accepted", reason: "answers-complete" });
    expect(repo.list({ limit: 20 })[0]?.evidenceRef).toContain("qitem-original");
  });

  it("names absent reaction metadata when a malformed event reaches routing", async () => {
    const result = await router.routeReaction({ type: "reaction_added" });
    expect(result).toMatchObject({ status: "accepted", reason: "reaction" });
    const row = must(repo.list({ limit: 20 })[0]);
    expect(row.summary).toBe("Founder via Slack: reacted :(unavailable): to qitem-original");
    expect(row.body).toContain("sender@external reacted :(unavailable): to your ask qitem-original in Slack.");
    expect(row.body).toContain("Source: slack channel=(unavailable) user=(unavailable) message_ts=(unavailable) event_ts=(unavailable)");
    expect(logs).toContain("reaction :(unavailable): on qitem-original -> person@external");
  });

  it("names an unavailable answer in a malformed incomplete-click result", async () => {
    const replies: string[] = [];
    const malformedRouter = new InboundRouter({
      queue: makeQueuePorts(repo), seen: new SeenStore(join(home, "malformed-seen"), nodeStateFs, clockReading(() => new Date())),
      deadLetter: new DeadLetterStore<SlackEvent>(join(home, "malformed-dead"), nodeStateFs, clockReading(() => new Date())), destination: "person@external",
      resolveSender: () => ({ admitted: true, source: "sender@external" }),
      resolveRoute: () => ({ destination: "person@external", correlationQitemId: qitemId("qitem-original") }),
      recordHumanAnswer: () => ({ status: "recorded", complete: false, answers: {}, questions: [] }),
      acknowledgeAnswer: ({ text }) => { replies.push(text); return Promise.resolve(true); },
    });
    const result = await malformedRouter.routeAction({ type: "block_actions", user: { id: "U1" }, channel: { id: "C1" },
      message: { ts: "100.0" }, actions: [{ block_id: "or-q:choice", action_id: "or-opt:yes" }] });
    expect(result).toMatchObject({ status: "accepted", reason: "answer-recorded" });
    expect(replies).toEqual(["Recorded: (answer unavailable). Still to answer: "]);
    expect(repo.list({ limit: 20 })).toHaveLength(0);
  });

  it("lands a reaction with its original decision as evidence", async () => {
    const result = await router.routeReaction({ type: "reaction_added", user: "U1", reaction: "eyes", event_ts: "101.1",
      item: { type: "message", channel: "C1", ts: "100.0" } });
    expect(result).toMatchObject({ status: "accepted", reason: "reaction" });
    expect(repo.list({ limit: 20 })[0]?.evidenceRef).toContain("qitem-original");
  });
});
