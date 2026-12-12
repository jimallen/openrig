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

describe("Slack inbound evidence on external human routes", () => {
  let home: string;
  let db: ReturnType<typeof createDb>;
  let repo: ComposedQueueRepository;
  let router: InboundRouter;
  let destination: string;
  let failNextCreate: boolean;
  beforeEach(() => {
    destination = "person@external";
    failNextCreate = false;
    home = mkdtempSync(join(tmpdir(), "slack-evidence-"));
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { validateRig: () => true });
    // Test double for the pending external-human guard. Original writer still persists real rows.
    const create = repo.create.bind(repo);
    vi.spyOn(repo, "create").mockImplementation((input) => {
      if (failNextCreate) {
        failNextCreate = false;
        return Promise.reject(new Error("write failed"));
      }
      if (input.destinationSession.endsWith("@external") && (!input.summary?.trim() || !input.evidenceRef?.trim())) {
        return Promise.reject(new Error("human_route_fields_required"));
      }
      return create(input);
    });
    router = new InboundRouter({
      queue: makeQueuePorts(repo), seen: new SeenStore(join(home, "seen"), nodeStateFs),
      deadLetter: new DeadLetterStore<SlackEvent>(join(home, "dead"), nodeStateFs), destination: "person@external",
      resolveSender: () => ({ admitted: true, source: "sender@external" }),
      resolveRoute: () => ({ destination, correlationQitemId: qitemId("qitem-original") }),
      recordHumanAnswer: () => ({ status: "recorded", complete: true, answers: { choice: "yes" },
        questions: [{ id: "choice", question: "Proceed?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }] }),
      resolveHumanReply: () => Promise.resolve("resolved"),
    });
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(home, { recursive: true, force: true }); });

  it("lands a message with the real channel and timestamp as evidence", async () => {
    const result = await router.route({ type: "message", user: "U1", text: "Please look", channel: "C1", ts: "100.1" });
    expect(result).toMatchObject({ landed: true });
    const row = repo.getById(result.qitemId!)!;
    expect(row.summary).toContain("Please look");
    expect(row.evidenceRef).toContain("C1");
    expect(row.evidenceRef).toContain("100.1");
  });

  it("keeps agent-addressed message metadata unchanged", async () => {
    destination = "worker@rig";
    const result = await router.route({ type: "message", user: "U1", text: "Please look", channel: "C1", ts: "100.3" });
    expect(result.landed).toBe(true);
    expect(repo.getById(result.qitemId!)?.evidenceRef).toBeNull();
  });

  it.each([undefined, "", "  "])("marks unavailable channel %s instead of inventing one", async (channel) => {
    const result = await router.route({ type: "message", user: "U1", text: "Please look", ts: "100.2", channel });
    expect(result).toMatchObject({ landed: true });
    const row = repo.getById(result.qitemId!)!;
    expect(row.evidenceRef).toContain("100.2");
    expect(row.evidenceRef).toMatch(/channel.*unavailable/i);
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
    expect(repo.list({ limit: 20 })).toHaveLength(0);
    expect(await router.retryDeadLetters()).toEqual({ retried: 1, landed: 1 });
    expect(repo.list({ limit: 20 })).toHaveLength(1);
    expect(repo.list({ limit: 20 })[0]?.evidenceRef).toContain("100.4");
  });

  it("lands a completed button answer with its original decision as evidence", async () => {
    const result = await router.routeAction({ type: "block_actions", user: { id: "U1" }, channel: { id: "C1" },
      message: { ts: "100.0" }, actions: [{ block_id: "or-q:choice", action_id: "or-opt:yes" }] });
    expect(result).toMatchObject({ status: "accepted", reason: "answers-complete" });
    expect(repo.list({ limit: 20 })[0]?.evidenceRef).toContain("qitem-original");
  });

  it("lands a reaction with its original decision as evidence", async () => {
    const result = await router.routeReaction({ type: "reaction_added", user: "U1", reaction: "eyes", event_ts: "101.1",
      item: { type: "message", channel: "C1", ts: "100.0" } });
    expect(result).toMatchObject({ status: "accepted", reason: "reaction" });
    expect(repo.list({ limit: 20 })[0]?.evidenceRef).toContain("qitem-original");
  });
});
