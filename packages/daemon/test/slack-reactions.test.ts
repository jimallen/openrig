import { clockReading } from "./helpers/clock-reading.js";
// #899 — an emoji reaction on an ask reaches the seat that asked, as a fact that seat
// interprets: who reacted, with which emoji, on which ask. It neither answers nor closes the
// ask. A reaction on any other message is ignored.
import { describe, it, expect } from "vitest";
import { InboundRouter, ingestDecision, handleEnvelope, type SlackEvent } from "../src/domain/gateway/slack/inbound.js";
import { SeenStore, DeadLetterStore } from "../src/domain/gateway/slack/state-store.js";
import { makeThreadRouteResolver } from "../src/domain/gateway/slack/thread-routing.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

function memFs() {
  const files: Map<string, string> = new Map();
  return {
    readFileIfPresent: (p: string) => files.get(p) ?? null,
    readFileSync: (p: string) => { const v = files.get(p); if (v === undefined) throw new Error("ENOENT"); return v; },
    existsSync: (p: string) => files.has(p),
    writeFileSync: (p: string, d: string) => { files.set(p, d); },
    appendFileSync: (p: string, d: string) => { files.set(p, (files.get(p) ?? "") + d); },
    rename: (a: string, b: string) => { files.set(b, files.get(a) ?? ""); files.delete(a); },
    mkdirp: () => { return; },
  };
}
const clock = () => new Date("2026-10-07T07:00:00Z");

interface Landed { qitemId: string; source: string; destination: string; tags: string[]; summary: string; body: string }

function harness(opts: { admitted?: boolean; failCreates?: number; newerRoot?: string; failLookups?: number } = {}) {
  const fs = memFs();
  const rows: Landed[] = [];
  const resolved: string[] = [];
  const logs: string[] = [];
  let failures = opts.failCreates ?? 0;
  let lookupFailures = opts.failLookups ?? 0;
  // One ask, posted in channel C1 as the root 400.0 of conversation qitem-ask-1 and owned by asker@rig.
  type ThreadMapArg = Parameters<typeof makeThreadRouteResolver>[0]["map"];
  const threadMap = stubOf<ThreadMapArg>({
    resolveByThread: (ts: string) => {
      if (lookupFailures > 0) { lookupFailures--; throw new Error("database is locked"); }
      return ts === "400.0" ? stubOf<NonNullable<ReturnType<ThreadMapArg["resolveByThread"]>>>({ seat: "asker@rig", channel: "C1", conversationId: "qitem-ask-1", threadTs: ts, state: "open" }) : null;
    },
    resolveByConversation: () => opts.newerRoot ? stubOf<NonNullable<ReturnType<ThreadMapArg["resolveByConversation"]>>>({ threadTs: opts.newerRoot }) : null,
    // Messages OpenRig posted into a thread: a long ask's reply part (400.5), and a second ask posted
    // into the first ask's thread (400.7), which belongs to its own seat, not to the thread's root.
    partOf: (ts: string, channel: string) => channel !== "C1" ? null
      : ts === "400.5" ? { threadTs: "400.0", seat: "asker@rig", conversationId: "qitem-ask-1" }
      : ts === "400.7" ? { threadTs: "400.0", seat: "other@rig", conversationId: "qitem-ask-2" }
      : null,
  });
  const deadLetter: DeadLetterStore<SlackEvent> = new DeadLetterStore("/d.jsonl", fs, clockReading(clock));
  const router = new InboundRouter(stubOf<ConstructorParameters<typeof InboundRouter>[0]>({
    queue: {
      createQitem: (input) => {
        if (failures > 0) { failures--; return Promise.reject(new Error("queue unavailable")); }
        const landed: Landed = { qitemId: input.qitemId ?? `q-${String(rows.length + 1)}`, source: input.source, destination: input.destination, tags: input.tags ?? [], summary: input.summary, body: input.body };
        if (!rows.some((row) => row.qitemId === landed.qitemId)) rows.push(landed);
        return Promise.resolve(mintQitemId(landed.qitemId));
      },
    },
    seen: new SeenStore("/s.jsonl", fs, clockReading(clock)),
    deadLetter,
    destination: "operator-agent@kernel",
    resolveSender: () => opts.admitted === false ? { admitted: false, teaching: "not registered" } : { admitted: true, source: "founder@humans" },
    resolveRoute: makeThreadRouteResolver({ map: threadMap, unroutedDestination: "orch-lead@team", log: (m: string) => logs.push(m) }),
    resolveHumanReply: (input: { qitemId: string }) => { resolved.push(input.qitemId); return Promise.resolve("resolved"); },
    log: (m: string) => logs.push(m),
  }));
  return { router, rows, resolved, deadLetter, logs };
}

const reaction = (over?: Partial<SlackEvent>): SlackEvent => ({
  type: "reaction_added",
  user: "U1",
  reaction: "white_check_mark",
  item: { type: "message", channel: "C1", ts: "400.0" },
  event_ts: "401.0",
  ...over,
});
const deliver = (h: ReturnType<typeof harness>, ev: SlackEvent) =>
  handleEnvelope({ envelope_id: "env-1", type: "events_api", payload: { event: ev } }, () => { return; }, h.router);

describe("#899 reactions on an ask", () => {
  it("reach the seat that asked, naming who reacted, the emoji and the ask, without answering it", async () => {
    const h = harness();
    expect(await deliver(h, reaction())).toEqual({ status: "accepted", reason: "reaction" });
    expect(h.rows).toHaveLength(1);
    const row = must(h.rows[0]);
    expect(row).toMatchObject({ source: "founder@humans", destination: "asker@rig" });
    expect(row.tags).toContain("human-reaction");
    expect(row.summary).toBe("Founder via Slack: reacted :white_check_mark: to qitem-ask-1");
    expect(row.body).toContain("founder@humans reacted :white_check_mark: to your ask qitem-ask-1");
    expect(row.body).toContain("doesn't answer or close the ask");
    expect(row.body).toContain("Source: slack channel=C1 user=U1 message_ts=400.0 event_ts=401.0");
    expect(h.logs).toContain("reaction :white_check_mark: on qitem-ask-1 -> asker@rig");
    // The seat decides what the reaction means; nothing resolves the ask for it.
    expect(h.resolved).toEqual([]);
  });

  it("land once when Slack redelivers an event, and each new reaction is its own row", async () => {
    const h = harness();
    await deliver(h, reaction());
    expect(await deliver(h, reaction())).toEqual({ status: "ignored", reason: "dup" });
    await deliver(h, reaction({ reaction: "eyes", event_ts: "402.0" }));
    expect(h.rows.map((row) => row.summary)).toEqual([
      "Founder via Slack: reacted :white_check_mark: to qitem-ask-1",
      "Founder via Slack: reacted :eyes: to qitem-ask-1",
    ]);
  });

  it("on an older root of the same ask still reach its seat", async () => {
    const h = harness({ newerRoot: "450.0" });
    expect(await deliver(h, reaction())).toEqual({ status: "accepted", reason: "reaction" });
    expect(h.rows[0]).toMatchObject({ destination: "asker@rig", summary: "Founder via Slack: reacted :white_check_mark: to qitem-ask-1" });
  });

  it("on a reply part OpenRig posted for a long ask reach the seat that asked, as on the ask itself", async () => {
    const h = harness({ newerRoot: "400.0" });
    expect(await deliver(h, reaction({ item: { type: "message", channel: "C1", ts: "400.5" } }))).toEqual({ status: "accepted", reason: "reaction" });
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0]).toMatchObject({ destination: "asker@rig", summary: "Founder via Slack: reacted :white_check_mark: to qitem-ask-1" });
  });

  it("on an ask posted into another ask's thread reach that ask's own seat, not the thread owner's", async () => {
    const h = harness();
    expect(await deliver(h, reaction({ item: { type: "message", channel: "C1", ts: "400.7" } }))).toEqual({ status: "accepted", reason: "reaction" });
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0]).toMatchObject({ destination: "other@rig", summary: "Founder via Slack: reacted :white_check_mark: to qitem-ask-2" });
  });

  it("are ignored on any message that isn't an ask, with no row for anyone", async () => {
    const h = harness();
    expect(await deliver(h, reaction({ item: { type: "message", channel: "C1", ts: "999.0" } }))).toEqual({ status: "ignored", reason: "not-an-ask" });
    expect(h.rows).toEqual([]);
    // The log says it was ignored, not that it went to the unrouted-signal destination.
    expect(h.logs.some((m) => m.includes("unrouted-signal"))).toBe(false);
    expect(h.logs.some((m) => m.includes("reaction ignored"))).toBe(true);
  });

  it("are ignored on another channel's message with the same timestamp as an ask", async () => {
    const h = harness();
    expect(await deliver(h, reaction({ item: { type: "message", channel: "C-OTHER", ts: "400.0" } }))).toEqual({ status: "ignored", reason: "not-an-ask" });
    expect(h.rows).toEqual([]);
  });

  it("survive a failed route lookup: dead-lettered, then landed once by the retry", async () => {
    const h = harness({ failLookups: 1 });
    expect(await deliver(h, reaction())).toEqual({ status: "dead-lettered", reason: "route_failed" });
    expect(h.logs).toContain("reaction route lookup failed for ts=400.0: database is locked");
    expect(h.logs).toContain("dead-lettered reaction on ts=400.0 (attempt 1)");
    expect(h.rows).toEqual([]);
    expect(h.deadLetter.readAll()).toHaveLength(1);
    expect(await h.router.retryDeadLetters()).toEqual({ retried: 1, landed: 1 });
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0]).toMatchObject({ destination: "asker@rig" });
  });

  it("names a missing message timestamp when a malformed reaction is ignored or dead-lettered", async () => {
    const ignored = harness();
    expect(await ignored.router.routeReaction({ type: "reaction_added" })).toMatchObject({ status: "ignored", reason: "not-an-ask" });
    expect(ignored.logs).toContain("reaction ignored: ts=(unavailable) is not an ask's message");
    expect(ignored.rows).toEqual([]);

    const fs = memFs();
    const logs: string[] = [];
    const deadLetter: DeadLetterStore<SlackEvent> = new DeadLetterStore("/dead-missing", fs, clockReading(clock));
    const failing = new InboundRouter(stubOf<ConstructorParameters<typeof InboundRouter>[0]>({
      queue: { createQitem: () => { throw new Error("must not create a row"); } },
      seen: new SeenStore("/seen-missing", fs, clockReading(clock)), deadLetter, destination: "operator-agent@kernel",
      resolveSender: () => ({ admitted: true, source: "founder@humans" }),
      resolveRoute: () => { throw new Error("route unavailable"); },
      log: (message: string) => { logs.push(message); },
    }));
    expect(await failing.routeReaction({ type: "reaction_added" })).toMatchObject({ status: "dead-lettered", reason: "route_failed" });
    expect(logs).toContain("reaction route lookup failed for ts=(unavailable): route unavailable");
    expect(logs).toContain("dead-lettered reaction on ts=(unavailable) (attempt 1)");
    expect(deadLetter.readAll()).toHaveLength(1);
  });

  it("from an unregistered person are refused", async () => {
    const h = harness({ admitted: false });
    expect(await deliver(h, reaction())).toEqual({ status: "refused", reason: "unregistered" });
    expect(h.rows).toEqual([]);
  });

  it("names absent senders in message, reaction and click refusals", async () => {
    const h = harness({ admitted: false });
    expect(await h.router.route({ type: "message", ts: "100.1", text: "hello" })).toMatchObject({ disposition: "refused", reason: "unregistered" });
    expect(await h.router.routeReaction({ type: "reaction_added" })).toMatchObject({ status: "refused", reason: "unregistered" });
    expect(await h.router.routeAction({ type: "block_actions", actions: [{ block_id: "or-q:choice", action_id: "or-opt:yes" }] }))
      .toMatchObject({ status: "refused", reason: "unregistered" });
    expect(h.logs).toContain("inbound REFUSED — unregistered sender (unavailable) (ts=100.1): not registered");
    expect(h.logs).toContain("reaction REFUSED — unregistered sender (unavailable): not registered");
    expect(h.logs).toContain("click REFUSED — unregistered sender (unavailable): not registered");
    expect(h.rows).toEqual([]);
  });

  it("preserves known sender text in message, reaction and click refusals", async () => {
    const h = harness({ admitted: false });
    await h.router.route({ type: "message", user: "U1", ts: "100.2", text: "hello" });
    await h.router.routeReaction(reaction());
    await h.router.routeAction({ type: "block_actions", user: { id: "U1" }, actions: [{ block_id: "or-q:choice", action_id: "or-opt:yes" }] });
    expect(h.logs).toContain("inbound REFUSED — unregistered sender U1 (ts=100.2): not registered");
    expect(h.logs).toContain("reaction REFUSED — unregistered sender U1: not registered");
    expect(h.logs).toContain("click REFUSED — unregistered sender U1: not registered");
    expect(h.rows).toEqual([]);
  });

  it("are admitted only when a person reacted to a message", () => {
    expect(ingestDecision(reaction())).toEqual({ ingest: true });
    expect(ingestDecision(reaction({ item: { type: "file", ts: "400.0" } }))).toEqual({ ingest: false, reason: "reaction-target" });
    expect(ingestDecision(reaction({ user: undefined }))).toEqual({ ingest: false, reason: "no-user" });
  });

  it("survive a failed create: dead-lettered, then landed once by the retry", async () => {
    const h = harness({ failCreates: 1 });
    expect(await deliver(h, reaction())).toEqual({ status: "dead-lettered", reason: "create_failed" });
    expect(h.deadLetter.readAll()).toHaveLength(1);
    expect(await h.router.retryDeadLetters()).toEqual({ retried: 1, landed: 1 });
    expect(h.rows).toHaveLength(1);
    expect(h.deadLetter.readAll()).toHaveLength(0);
  });
});
