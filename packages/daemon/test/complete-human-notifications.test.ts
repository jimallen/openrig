import { clockReading } from "./helpers/clock-reading.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { slackTransportFromFetch } from "../src/adapters/slack-http-transport.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { nodeStateFs } from "../src/adapters/node-slack-state-files.js";
import { nodeDispatchBufferFiles } from "../src/adapters/node-dispatch-buffer-files.js";
import { nodeHumanRegistryFiles } from "../src/adapters/node-human-registry-files.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { queueRoutes } from "../src/routes/queue.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { archiveAgedTerminalTransitions } from "../src/adapters/sqlite-storage-retention.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { buildOutboundMessage, escapeSlackText, reconcileToken } from "../src/domain/gateway/slack/message.js";
import { subsystemSlackDeliver } from "./helpers/slack-gateway-files.js";
import { SeenStore } from "../src/domain/gateway/slack/state-store.js";
import { makeQueuePorts } from "../src/domain/gateway/slack/queue-access.js";
import { buildSlackGatewayWire, makeHumanReplyResolver } from "./helpers/slack-gateway-files.js";
import { DEFAULT_CONFIG, saveConfig } from "../src/adapters/node-slack-config-files.js";
import { resolveSlackHandle } from "../src/domain/gateway/human-registry.js";
import { makePendingDigestMemberships } from "../src/domain/gateway/digest-memberships.js";
import { runDeliveryDigestFlush } from "../src/domain/policies/delivery-digest-flush.js";
import type { OutboundDecision } from "../src/domain/gateway/protocol.js";
import type { SlackTransport } from "../src/domain/gateway/slack/slack-api.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

const registry = { ok: true as const, entities: [{ entityId: "human-founder", class: "human" as const, displayName: "Founder", address: "human-founder@external", connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle: "UFOUNDER" }], prefs: { deliveryClass: "A" as const } }] };
const request = { sourceSession: "author@rig", destinationSession: "human-founder@external", summary: "Use the repaired view?", body: "Why: restores readable status. Recommendation: proceed; status briefly pauses. Approve or hold?", evidenceRef: "/private/retained-proof.md", nudge: false };
const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

describe("complete human notifications", () => {
  function requireNotification<T>(notification: T | null): T {
    if (notification === null) throw new Error("missing owner notification");
    return notification;
  }

  it("refuses a missing owner notification in the fixture", () => {
    expect(() => requireNotification(null)).toThrow("missing owner notification");
    expect(requireNotification({ transitionId: 1 })).toEqual({ transitionId: 1 });
  });
  let home: string;
  let db: ReturnType<typeof createDb>;
  let repo: ComposedQueueRepository;
  const stops: (() => void)[] = [];
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "complete-human-"));
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, loadHumanRegistry: () => registry });
  });
  afterEach(() => { for (const stop of stops.splice(0)) stop(); db.close(); rmSync(home, { recursive: true, force: true }); });

  it("keeps the complete action beyond the old excerpt in blocks and accessible fallback", () => {
    const body = "Context. ".repeat(100) + "\nAction: approve or hold.";
    const result = buildOutboundMessage({ qitemId: mintQitemId("q"), summary: "Decision", body }, { sourceLabel: "proof", reconcileMarker: reconcileToken("d") });
    expect(result.text).toContain(body);
    expect(JSON.stringify(result.blocks)).toContain("Action: approve or hold.");
    expect(result.text).toContain(reconcileToken("d"));
  });

  it("handles actual escaped section boundaries without cutting Unicode or entities", () => {
    const body = "😀".repeat(1498) + "<&";
    expect(() => buildOutboundMessage({ qitemId: mintQitemId("q"), body }, { sourceLabel: "proof" })).toThrow(/maximum 3000/);
    const fits = "😀".repeat(1495) + "<&";
    const result = buildOutboundMessage({ qitemId: mintQitemId("q"), body: fits }, { sourceLabel: "proof" });
    expect(result.text).toContain(escapeSlackText(fits));
    expect(result.text).not.toContain("\uFFFD");
  });

  it("refuses subject, fallback and attachment overflow explicitly", () => {
    expect(() => buildOutboundMessage({ qitemId: mintQitemId("q"), summary: "x".repeat(3000) }, { sourceLabel: "proof" })).toThrow(/subject/);
    expect(() => buildOutboundMessage({ qitemId: mintQitemId("q"), summary: "s".repeat(1000), body: "b".repeat(2900) }, { sourceLabel: "proof" })).toThrow(/complete fallback/);
    expect(() => buildOutboundMessage({ qitemId: mintQitemId("q"), body: "safe" }, { sourceLabel: "proof", mediaRefs: [{ imageUrl: "https://example.invalid/a.png", altText: "x".repeat(2001) }] })).toThrow(/image description/);
    const result = buildOutboundMessage({ qitemId: mintQitemId("q"), body: "No action needed." }, { sourceLabel: "proof", mediaRefs: [{ imageUrl: "https://example.invalid/a.png", altText: "Capacity graph" }] });
    expect(result.text).toContain("Image: Capacity graph");
  });

  it("preserves legacy decisions and classifies explicit updates without prose/tag inference", async () => {
    const legacy = await repo.create({ ...request, body: "FYI no action needed", tags: ["informational"] });
    const update = await repo.create({ ...request, humanIntent: "update", tags: ["escalation"], humanDetail: "Retained supplemental context." });
    const rows = await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({});
    expect(rows.find((q) => q.qitemId === legacy.qitemId)).toMatchObject({ ownerNotificationKind: "human-required", ownerNotificationLevel: "ALERT" });
    expect(rows.find((q) => q.qitemId === update.qitemId)).toMatchObject({ humanIntent: "update", humanDetail: "Retained supplemental context.", ownerNotificationKind: "human-update", ownerNotificationLevel: "NOTICE" });
    expect(repo.listAttention().map((q) => q.qitemId)).toEqual([legacy.qitemId]);
    expect(repo.list({ compact: true }).find((q) => q.qitemId === update.qitemId)?.humanIntent).toBe("update");
    const work = await repo.create({ ...request, destinationSession: "worker@rig" });
    expect(() => repo.update({ qitemId: work.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: update.qitemId, transitionNote: "await update" })).toThrow(/not an approval dependency/);
    const badHumanIntent: string = "urgent";
    await expect(repo.create({ ...request, humanIntent: badHumanIntent as "decision" | "update" })).rejects.toThrow(/decision or update/);
    await expect(repo.create({ ...request, destinationSession: "worker@rig", humanIntent: "update" })).rejects.toThrow(/human destination/);
  });

  it("applies the canonical external/legacy predicate before LIMIT; tier/malformed/nonhuman rows cannot crowd it out", async () => {
    const external = await repo.create(request);
    const legacy = await repo.create({ ...request, destinationSession: "human-founder@kernel" });
    const parked = await repo.create({ ...request, destinationSession: "worker@rig" });
    db.prepare("UPDATE queue_items SET state='blocked', blocked_on='human-founder@external' WHERE qitem_id=?").run(parked.qitemId);
    for (const destinationSession of ["human-@kernel", "@external", "x@external@host", "worker@rig", "human-founder@external.invalid"]) {
      const row = await repo.create({ ...request, destinationSession: "worker@rig" });
      db.prepare("UPDATE queue_items SET destination_session=?, tier='human-gate', ts_created='2099-01-01' WHERE qitem_id=?").run(destinationSession, row.qitemId);
    }
    expect(repo.listAttention({ limit: 3 }).map((q) => q.qitemId).sort()).toEqual([external.qitemId, legacy.qitemId, parked.qitemId].sort());
  });

  it.each([false, true])("resumes only a missing/ambiguous supplemental part across reconstruction (landed=%s)", async (landed) => {
    const posted: { text: string; ts: string; thread_ts?: string }[] = [];
    let calls = 0;
    const transport: SlackTransport = slackTransportFromFetch((url, init) => Promise.resolve().then(() => {
      if (!url.endsWith("chat.postMessage")) return reply({ ok: true, messages: posted });
      const content = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { text: string; thread_ts?: string }; calls++;
      const msg = { ...content, ts: `${String(100 + calls)}.1` };
      if (calls !== 2 || landed) posted.push(msg);
      if (calls === 2) throw new Error("synthetic timeout");
      return reply({ ok: true, ts: msg.ts });
    }));
    const delivered = new SeenStore(join(home, "delivered"), nodeStateFs, clockReading(() => new Date()));
    const attempted = new SeenStore(join(home, "attempted"), nodeStateFs, clockReading(() => new Date()));
    const outboundSeen = new SeenStore(join(home, "seen"), nodeStateFs, clockReading(() => new Date()));
    const onPosted = vi.fn();
    const opts = { botToken: "synthetic", channel: "C-TEST", sourceLabel: "fixture", transport, delivered, attempted, outboundSeen, onPosted };
    const decision: OutboundDecision = { kind: "outbound_decision", decisionId: "stable", op: "post_message", entityBindingRef: request.destinationSession, payload: { ...request, qitemId: "q", humanDetail: "Supplemental context only." } };
    expect((await subsystemSlackDeliver(opts)(decision)).ok).toBe(false);
    expect(onPosted).not.toHaveBeenCalled();
    expect(outboundSeen.load().has("q")).toBe(false);
    expect(delivered.load().has("stable")).toBe(false);
    expect((await subsystemSlackDeliver(opts)(decision)).ok).toBe(true);
    expect(calls).toBe(landed ? 2 : 3);
    expect(posted.filter((p) => !p.thread_ts)).toHaveLength(1);
    expect(posted[1]?.thread_ts).toBe("101.1");
    expect(onPosted).toHaveBeenCalledTimes(1);
    expect(delivered.load().has("stable")).toBe(true);
    expect((await subsystemSlackDeliver(opts)(decision)).ok).toBe(true);
    expect(calls).toBe(landed ? 2 : 3);
  });

  it("preflights every part: content that can't be posted causes zero posts and a visible correction", async () => {
    // A long detail is now split into thread replies (#897); an oversized subject still can't be posted.
    const fetchTransport = vi.fn(); const transport = slackTransportFromFetch(fetchTransport); const failed = vi.fn();
    const deliver = subsystemSlackDeliver({ botToken: "synthetic", channel: "C", sourceLabel: "fixture", transport, delivered: new SeenStore(join(home, "d"), nodeStateFs, clockReading(() => new Date())), attempted: new SeenStore(join(home, "a"), nodeStateFs, clockReading(() => new Date())), outboundSeen: new SeenStore(join(home, "s"), nodeStateFs, clockReading(() => new Date())), onTransportFailed: failed });
    const result = await deliver({ kind: "outbound_decision", decisionId: "d", op: "post_message", entityBindingRef: request.destinationSession, payload: { ...request, qitemId: "q", summary: "x".repeat(3001), humanDetail: "Supplemental context." } });
    expect(result).toMatchObject({ ok: false, class: "human-message-unrenderable" });
    expect(fetchTransport).not.toHaveBeenCalled(); expect(failed).toHaveBeenCalledOnce();
  });

  it("runs queue→wire→complete quiet multipart delivery→done and bounded Feed history without a human decision", async () => {
    const item = await repo.create({ ...request, humanIntent: "update", body: "The release is ready. No action needed.", humanDetail: "Known limit: this is synthetic delivery proof.", tags: ["escalation"] });
    const secrets = join(home, "fake.env"); writeFileSync(secrets, "SLACK_BOT_TOKEN=xox" + "b-EXAMPLE-fake\n", { mode: 0o600 });
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-TEST", secretsEnvFile: secrets, minimumLevelThatInterrupts: "NOTICE" }, home);
    const posts: Record<string, unknown>[] = [];
    const wire = buildSlackGatewayWire({ clock: clockReading(() => new Date()), bufferFiles: nodeDispatchBufferFiles, stateFiles: nodeStateFs, humanFiles: nodeHumanRegistryFiles, credentialFiles: TMP_CREDENTIAL_FILES, env: {}, home, queueRepo: repo, registry: { loadHumanRegistry: () => registry, resolveSlackHandle }, transport: slackTransportFromFetch((_url, init) => { posts.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>); return Promise.resolve(reply({ ok: true, ts: `${String(posts.length)}.1` })); }) });
    stops.push(() => { wire.stop(); }); wire.startServices?.();
    const [alert] = await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({});
    expect(wire.dispatcher.dispatch("post_message", request.destinationSession, alert)).toMatchObject({ ok: true });
    await vi.waitFor(() => { expect(repo.getById(item.qitemId)?.state).toBe("done"); });
    expect(posts).toHaveLength(2); expect(JSON.stringify(posts)).not.toContain("<@UFOUNDER>");
    expect(posts[1]?.["thread_ts"]).toBe(posts[0] ? "1.1" : "missing");
    const history = repo.listDeliveredHumanUpdates({ limit: 1 });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ qitemId: item.qitemId, state: "done", humanIntent: "update", evidenceRef: request.evidenceRef });
    expect(history[0]?.deliveryReceipt).toContain("kind=human-update");
    expect(repo.listTransitions(item.qitemId).some((t) => t.ownerNotificationKind === "human-decision-resolved")).toBe(false);
    const act = vi.fn();
    expect(await makeHumanReplyResolver(repo, stubOf<NonNullable<Parameters<typeof makeHumanReplyResolver>[1]>>({ act }))(stubOf<Parameters<ReturnType<typeof makeHumanReplyResolver>>[0]>({ qitemId: item.qitemId, actorSession: request.destinationSession, decision: "Thanks" }))).toBe("not-applicable");
    expect(act).not.toHaveBeenCalled();
    // Receipt retention remains queryable without keeping terminal transitions hot.
    archiveAgedTerminalTransitions(db, { nowIso: "2099-01-02T00:00:00Z", batchSize: 10 }, new SqliteQueueTransitions(db));
    expect(repo.listDeliveredHumanUpdates({ limit: 1 })[0]?.qitemId).toBe(item.qitemId);
  });

  it("repairs the final receipt after all parts landed without repeating any part", async () => {
    let posts = 0;
    const onPosted = vi.fn().mockImplementationOnce(() => { throw new Error("synthetic receipt failure"); });
    const opts = { botToken: "synthetic", channel: "C", sourceLabel: "fixture", delivered: new SeenStore(join(home, "d"), nodeStateFs, clockReading(() => new Date())), attempted: new SeenStore(join(home, "a"), nodeStateFs, clockReading(() => new Date())), outboundSeen: new SeenStore(join(home, "s"), nodeStateFs, clockReading(() => new Date())), onPosted,
      transport: slackTransportFromFetch(() => Promise.resolve().then(() => reply({ ok: true, ts: `${String(++posts)}.1` }))) };
    const decision: OutboundDecision = { kind: "outbound_decision", decisionId: "receipt-repair", op: "post_message", entityBindingRef: request.destinationSession, payload: { ...request, qitemId: "q", humanDetail: "Related context." } };
    expect(await subsystemSlackDeliver(opts)(decision)).toMatchObject({ ok: false, class: "receipt-failed" });
    expect(posts).toBe(2); expect(opts.outboundSeen.load().has("q")).toBe(false);
    expect(await subsystemSlackDeliver(opts)(decision)).toEqual({ ok: true });
    expect(posts).toBe(2); expect(onPosted).toHaveBeenCalledTimes(2);
  });

  it("exposes additive intent through HTTP and bounds delivered history with honest truncation", async () => {
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("queueRepo", repo); await next(); });
    app.route("/api/queue", queueRoutes());
    const create = (value: unknown) => app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": request.sourceSession }, body: JSON.stringify(value) });
    expect((await create({ ...request, humanIntent: "arbitrary" })).status).toBe(400);
    for (let i = 0; i < 2; i++) {
      const response = await create({ ...request, humanIntent: "update", humanDetail: `Supplement ${String(i)}` });
      expect(response.status).toBe(201);
      const item = (await response.json()) as { qitemId: ReturnType<typeof repo.listDeliveredHumanUpdates>[number]["qitemId"]; humanIntent?: string; humanDetail?: string }; expect(item.humanIntent).toBe("update");
      expect(item.humanDetail).toBe(`Supplement ${String(i)}`);
      repo.update({ qitemId: item.qitemId, actorSession: "daemon@kernel", state: "done", closureReason: "no-follow-on", transitionNote: `slack-owner-notification-posted notification_key=${item.qitemId}:fixture level=NOTICE kind=human-update message_ts=${String(i)}.1` });
    }
    const result = (await (await app.request("/api/queue/human-updates?limit=1")).json()) as { limit: number; truncated: boolean; items: { deliveryReceipt?: string }[] };
    expect(result).toMatchObject({ limit: 1, truncated: true }); expect(result.items).toHaveLength(1);
    expect(must(result.items[0]).deliveryReceipt).toContain("kind=human-update");
    expect((await app.request("/api/queue/human-updates?limit=101")).status).toBe(400);
    expect(await (await app.request("/api/queue/list?attention=1")).json()).toEqual([]);
  });

  it("keeps failed FYIs pending and out of delivered history", async () => {
    const item = await repo.create({ ...request, humanIntent: "update" });
    expect(item.state).toBe("pending"); expect(repo.listDeliveredHumanUpdates()).toEqual([]);
    repo.update({ qitemId: item.qitemId, actorSession: "daemon@kernel", transitionNote: "slack-owner-notification-transport-failed notification_key=x class=transport error=synthetic" });
    expect(repo.getById(item.qitemId)?.state).toBe("pending"); expect(repo.listDeliveredHumanUpdates()).toEqual([]);
  });

  it("keeps digest timing but dispatches each human request/update completely with stable identity", async () => {
    for (const humanIntent of ["decision", "update"] as const) {
      const item = await repo.create({ ...request, humanIntent, humanDetail: "Supplemental detail." });
      const notification = requireNotification(repo.transitionLog.latestOwnerNotificationForQitem(item.qitemId));
      const key = `${item.qitemId}:${String(notification.transitionId)}`;
      repo.update({ qitemId: item.qitemId, actorSession: "daemon@kernel", transitionNote: `delivery-decision: digest window=4h notification_key=${key}` });
    }
    const dispatch = vi.fn<(op: string, dest: string, payload: unknown, opts?: { decisionId?: string }) => { ok: boolean }>(() => ({ ok: true }));
    const input = { digestMemberships: makePendingDigestMemberships(home, nodeDispatchBufferFiles), queueRepo: repo, registry: { loadHumanRegistry: () => registry }, home, dispatch, window: "4h" as const };
    expect(await runDeliveryDigestFlush(input)).toEqual({ dispatched: 2, members: 2 });
    const first = dispatch.mock.calls;
    expect(first.every((call) => {
      const payload = call[2] as { body?: string; humanDetail?: string };
      return payload.body === request.body && payload.humanDetail === "Supplemental detail.";
    })).toBe(true);
    const ids = first.map((call) => call[3]?.decisionId);
    await runDeliveryDigestFlush(input);
    expect(dispatch.mock.calls.slice(2).map((call) => call[3]?.decisionId)).toEqual(ids);
  });
});
