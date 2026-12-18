import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { slackTransportFromFetch } from "../src/adapters/slack-http-transport.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
// OPR.0.5.6.14 — gateway external routing: the fresh base-scoped REDs.
// Already folded at this base (regression FLOORS here, never absence REDs):
// the @external gateway-owned wake branch, the OWNER level enum/classifier/
// dials (076), blocker registry-resolution, receipt-bound dedupe, and the
// external-admission refusal. What these pins buy is the REMAINING defect set:
// (1) no named single resolver seam — the external branch is an inline `if`,
// registry-resolved ALIASES (human-founder@kernel — the live 4-row specimen
// class) still fall through to tmux, and unknown destinations get raw tmux
// wording instead of a teaching refusal; (2) the 8f291c37 shape — a receipt
// write that throws after a successful post escapes the deliver seam instead
// of retain-and-repair; (3) transport-failed transitions do not exist;
// (4) undelivered/classifyNudgeFailure read only the nudge literal and never
// consult the delivery ledger (the 34a6ad0b contradiction); (5) the row face
// carries no delivery outcome.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { queueTransitionsArchiveSchema } from "../src/db/migrations/054_queue_transitions_archive.js";
import { ownerNotificationLevelsSchema } from "../src/db/migrations/076_owner_notification_levels.js";
import { externalCliAttachmentSchema } from "../src/db/migrations/019_external_cli_attachment.js";
import { rigArchiveSchema } from "../src/db/migrations/042_rig_archive.js";
import { occupantTenuresSchema } from "../src/db/migrations/060_occupant_tenures.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { subsystemSlackDeliver } from "./helpers/slack-gateway-files.js";
import type { HumanFragment } from "../src/domain/gateway/human-registry.js";
import { makeQueuePorts } from "../src/domain/gateway/slack/queue-access.js";
import { Hono } from "hono";
import { queueRoutes } from "../src/routes/queue.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { setContextValue } from "./helpers/context.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

const HERE = dirname(fileURLToPath(import.meta.url));

const FOUNDER_FRAGMENT: HumanFragment = stubOf<HumanFragment>({
  // Fragment convention: address = <entityId>@external, so the entityId is the
  // full local part — which is exactly what makes the kernel ALIAS resolvable
  // (parseSessionName("human-founder@kernel").member === "human-founder").
  entityId: "human-founder",
  class: "human",
  displayName: "The Founder",
  address: "human-founder@external",
  connectorBindings: [stubOf<HumanFragment["connectorBindings"][number]>({ connectorRef: "U0FOUNDER", kind: "slack" })],
  prefs: { deliveryClass: "B" },
});

const EVIDENCE = "shared-docs/rigs/v-openrig-build/state/evidence-s14.md";

function makeHarness(opts?: { registryReadable?: () => boolean; entities?: () => HumanFragment[] }) {
  const db = createDb();
  migrate(db, [
    coreSchema, bindingsSessionsSchema, externalCliAttachmentSchema, eventsSchema, queueItemsSchema,
    queueTransitionsSchema, outboxEntriesSchema, queueTransitionsArchiveSchema,
    ownerNotificationLevelsSchema, rigArchiveSchema, occupantTenuresSchema, outboxTargetNodeSchema,
  ]);
  const bus = new EventBus(new SqliteRigEventLog(db));
  const sends: { session: string; text: string }[] = [];
  const repo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
    transport: {
      send: (sessionName: string, text: string) => {
        sends.push({ session: sessionName, text });
        // Real-tmux behavior for anything without a live pane in this fixture:
        return Promise.resolve(sessionName === "dev-a@rig1"
          ? { ok: true, verified: true }
          : { ok: false, error: `Session '${sessionName}' not found: tmux reports no session with this name. No text was sent. Check available sessions with: rig ps --nodes` });
      },
    },
    loadHumanRegistry: () => opts?.registryReadable?.() === false
      ? { ok: false as const, error: "fixture registry unreadable" }
      : { ok: true as const, entities: opts?.entities?.() ?? [FOUNDER_FRAGMENT] },
  });
  repo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
  // Topology fixture: exactly one known pane-bound seat, dev-a@rig1.
  db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'rig1')").run();
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-a', 'rig-1', 'dev.a', 'claude-code')").run();
  db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES ('sess-a', 'node-a', 'dev-a@rig1')").run();
  db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session) VALUES ('binding-a', 'node-a', 'tmux', 'dev-a@rig1')").run();
  return { db, repo, sends };
}

describe("OPR.0.5.6.14 — one destination resolver, no fall-through", () => {
  let h: ReturnType<typeof makeHarness>;
  beforeEach(() => { h = makeHarness(); });

  it.each(["human-operator@kernel", "operator-human@kernel", "operator-admin@kernel"])("upgrade keeps pending %s visible: exact conflict or registry resolution, never implied delivery", async (alias) => {
    const local = must(alias.split("@")[0]);
    const entities: HumanFragment[] = [FOUNDER_FRAGMENT];
    const fixture = makeHarness({ entities: () => entities });
    const item = await fixture.repo.create({ sourceSession: "dev-a@rig1", destinationSession: alias,
      tier: "human-gate", summary: "Legacy decision", evidenceRef: EVIDENCE, body: "preserve these bytes" });
    await vi.waitFor(() => { expect(must(fixture.repo.getById(item.qitemId)).lastNudgeResult).not.toBeNull(); });
    expect(fixture.repo.getById(item.qitemId)).toMatchObject({ state: "pending", body: "preserve these bytes", lastNudgeResult: expect.stringMatching(/unroutable/) as unknown });
    expect(fixture.sends).toHaveLength(0);
    const ports = makeQueuePorts(fixture.repo, { loadHumanRegistry: () => ({ ok: true, entities }) });
    expect(await ports.listHumanAlerts({})).toHaveLength(0);
    entities.push({ ...FOUNDER_FRAGMENT, entityId: local, address: `${local}@external` });
    // Registration does not replay an older unclassified obligation. Its explicit
    // failed-routing record remains for an operator to reconcile deliberately.
    expect(await ports.listHumanAlerts({})).toHaveLength(0);
    const registered = await fixture.repo.create({ sourceSession: "dev-a@rig1", destinationSession: alias,
      summary: "Registered legacy spelling", evidenceRef: EVIDENCE, body: "new explicit request" });
    await vi.waitFor(() => { expect(must(fixture.repo.getById(registered.qitemId)).lastNudgeResult).not.toBeNull(); });
    const alerts = await ports.listHumanAlerts({});
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ qitemId: registered.qitemId, destinationSession: `${local}@external` });
    expect(fixture.repo.getById(item.qitemId)).toMatchObject({ state: "pending", destinationSession: alias, body: "preserve these bytes" });
    expect(fixture.repo.listTransitions(item.qitemId).filter((row) => row.transitionNote?.includes("slack-owner-notification-posted"))).toHaveLength(0);
    expect(fixture.sends).toHaveLength(0);
    fixture.db.close();
  });

  it("THE 4-ROW CLASS DIES: a registry-resolved human ALIAS (kernel virtual seat) never touches tmux and records gateway-owned", async () => {
    const item = await h.repo.create({
      sourceSession: "orch-lead@v-openrig-build",
      destinationSession: "human-founder@kernel",
      body: "escalation for the founder via the kernel alias",
      summary: "Founder decision ask (alias-addressed)",
      evidenceRef: EVIDENCE,
    });
    await vi.waitFor(() => { expect(must(h.repo.getById(item.qitemId)).lastNudgeResult).not.toBeNull(); });
    expect(h.sends, "tmux transport must never be consulted for a registry-resolved human").toHaveLength(0);
    const fresh = must(h.repo.getById(item.qitemId));
    expect(fresh.lastNudgeResult).toMatch(/^gateway-owned/);
    expect(fresh.lastNudgeResult, "the honest wording names the registry resolution").toMatch(/registry|registered human/i);
    expect(fresh.lastNudgeResult).not.toMatch(/tmux reports no session/);
  });

  it("FLOOR: the @external class stays gateway-owned (folded behavior unchanged)", async () => {
    const item = await h.repo.create({
      sourceSession: "orch-lead@v-openrig-build",
      destinationSession: "human-founder@external",
      body: "direct external alert",
      summary: "Founder alert",
      evidenceRef: EVIDENCE,
    });
    await vi.waitFor(() => { expect(must(h.repo.getById(item.qitemId)).lastNudgeResult).not.toBeNull(); });
    expect(h.sends).toHaveLength(0);
    expect(must(h.repo.getById(item.qitemId)).lastNudgeResult).toMatch(/^gateway-owned/);
  });

  it("UNROUTABLE STAYS LOUD AND STRUCTURED: an unknown destination gets a teaching refusal, never raw tmux wording", async () => {
    const item = await h.repo.create({
      sourceSession: "orch-lead@v-openrig-build",
      destinationSession: "ghost-writer@nowhere",
      body: "row to a destination that is neither topology nor registry",
      nudge: true,
    });
    await vi.waitFor(() => { expect(must(h.repo.getById(item.qitemId)).lastNudgeResult).not.toBeNull(); });
    const fresh = must(h.repo.getById(item.qitemId));
    expect(h.sends, "tmux is not consulted for a destination it can never hold").toHaveLength(0);
    expect(fresh.lastNudgeResult, "the refusal teaches both checks performed").toMatch(/not a known seat|no registered human|unroutable/i);
    expect(fresh.lastNudgeResult).not.toMatch(/tmux reports no session/);
  });

  // z7 (Jim, 2026-10-28): human@kernel is the operator's local inbox, a held destination. Live specimen at c07871fbf:
  // every row to it recorded "unroutable: 'human@kernel' has no terminal transport ... names no registered human".
  it("LOCAL HUMAN INBOX: human@kernel is held, not unroutable: tmux is never consulted and nothing reads as a failed or gateway-owned wake", async () => {
    const item = await h.repo.create({
      sourceSession: "orch-lead@v-openrig-build", destinationSession: "human@kernel",
      body: "daily report", summary: "Steward daily report", evidenceRef: EVIDENCE,
    });
    await vi.waitFor(() => { expect(must(h.repo.getById(item.qitemId)).lastNudgeResult).not.toBeNull(); });
    const fresh = must(h.repo.getById(item.qitemId));
    expect(h.sends).toHaveLength(0);
    expect(fresh.state).toBe("pending");
    expect(fresh.lastNudgeResult).toMatch(/^held-local-inbox:/);
    expect(fresh.lastNudgeResult).not.toMatch(/unroutable|failed|gateway-owned|tmux/);
    expect(h.repo.findUndelivered()).toHaveLength(0);
    // The create staged a wake intent (outbox "wake-intent-<id>"). Its final state is what the daemon-start drain
    // (drainPendingWakeIntents) tallies as delivered / failed; a held inbox row is delivered, never a failed wake.
    const intent = h.db.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id = ?").get(`wake-intent-${item.qitemId}`) as { delivery_state: string } | undefined;
    expect(intent?.delivery_state).toBe("delivered");
  });

  it("LOCAL HUMAN INBOX IS ONE LITERAL: near-miss human addresses stay unroutable and loud", () => {
    for (const near of ["human-typo@kernel", "human@host", "human@kernel2", "Human@kernel"]) {
      expect(h.repo.classifyDestinationOf(near).class, near).toBe("unroutable");
    }
    expect(h.repo.classifyDestinationOf("human@kernel").class).toBe("local-human-inbox");
  });

  it("LOCAL HUMAN INBOX YIELDS: a registered human named 'human' or a real pane for human@kernel still wins its own class", () => {
    const registered = makeHarness({ entities: () => [{ ...FOUNDER_FRAGMENT, entityId: "human", address: "human@external" }] });
    expect(registered.repo.classifyDestinationOf("human@kernel")).toMatchObject({ class: "gateway-routable", via: "registry-alias" });
    registered.db.close();
    h.db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-h', 'rig-1', 'human', 'terminal')").run();
    h.db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES ('sess-h', 'node-h', 'human@kernel')").run();
    h.db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session) VALUES ('binding-h', 'node-h', 'tmux', 'human@kernel')").run();
    expect(h.repo.classifyDestinationOf("human@kernel").class).toBe("pane-bound");
  });

  // z7 review F7 census (a4): findUndelivered feeds GET /api/queue/undelivered (rig queue undelivered) and the stuck sweep.
  // A row written before the inbox existed still carries the old "unroutable:" literal; it is held, not undelivered.
  const LEGACY_UNROUTABLE = "unroutable: 'human@kernel' has no terminal transport on this daemon and names no registered human";
  async function legacyRow(destination: string, nudgeResult: string) {
    const item = await h.repo.create({ sourceSession: "orch-lead@v-openrig-build", destinationSession: "dev-a@rig1", body: "legacy", summary: "legacy", evidenceRef: EVIDENCE, nudge: false });
    h.db.prepare("UPDATE queue_items SET destination_session = ?, last_nudge_result = ? WHERE qitem_id = ?").run(destination, nudgeResult, item.qitemId);
    return item.qitemId;
  }

  it("LOCAL HUMAN INBOX LEGACY ROWS: a pending human@kernel row with the old unroutable/failed literal is held, not listed as undelivered", async () => {
    const legacyUnroutable = await legacyRow("human@kernel", LEGACY_UNROUTABLE);
    const legacyFailed = await legacyRow("human@kernel", "failed: Session 'human@kernel' not found");
    const ids = h.repo.findUndelivered({}).map((u) => u.qitemId);
    expect(ids).not.toContain(legacyUnroutable);
    expect(ids).not.toContain(legacyFailed);
  });

  it("LOCAL HUMAN INBOX LEGACY ROWS: controls — near-miss addresses and a pane named human@kernel keep their failure rows", async () => {
    const typo = await legacyRow("human-typo@kernel", LEGACY_UNROUTABLE.replace("human@kernel", "human-typo@kernel"));
    const other = await legacyRow("human@host", "unroutable: 'human@host' has no terminal transport on this daemon and names no registered human");
    const paneRow = await legacyRow("dev-a@rig1", "failed: tmux reports no session");
    h.db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-h', 'rig-1', 'human', 'terminal')").run();
    h.db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES ('sess-h', 'node-h', 'human@kernel')").run();
    h.db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session) VALUES ('binding-h', 'node-h', 'tmux', 'human@kernel')").run();
    const realPane = await legacyRow("human@kernel", "failed: tmux reports no session");
    const ids = h.repo.findUndelivered({}).map((u) => u.qitemId).sort();
    expect(ids).toEqual([typo, other, paneRow, realPane].sort());
  });

  it("LOCAL HUMAN INBOX LEGACY ROWS: one call, mixed order — inbox, then a near-miss, then inbox again: the near-miss failure stays listed", async () => {
    const first = await legacyRow("human@kernel", LEGACY_UNROUTABLE);
    const typo = await legacyRow("human-typo@kernel", LEGACY_UNROUTABLE.replace("human@kernel", "human-typo@kernel"));
    const last = await legacyRow("human@kernel", LEGACY_UNROUTABLE);
    // findUndelivered orders by ts_created; pin the order so the destination sequence is the one under test.
    [first, typo, last].forEach((id, i) => h.db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(`2026-10-01T00:00:0${String(i)}.000Z`, id));
    expect(h.repo.findUndelivered({}).map((u) => u.qitemId)).toEqual([typo]);
  });

  it("LOCAL HUMAN INBOX LEGACY ROWS: with the registry unreadable the exact inbox literal is still the inbox class and its legacy row stays held", async () => {
    h = makeHarness({ registryReadable: () => false });
    const inbox = await legacyRow("human@kernel", LEGACY_UNROUTABLE);
    // An unreadable registry cannot promote or demote a registered human; the exact inbox literal still classifies as the inbox.
    expect(h.repo.classifyDestinationOf("human@kernel").class).toBe("local-human-inbox");
    expect(h.repo.findUndelivered({}).map((u) => u.qitemId)).not.toContain(inbox);
  });

  it("FLOOR: pane-bound dispatch is byte-identical — the known seat rides terminal transport unchanged", async () => {
    const item = await h.repo.create({
      sourceSession: "orch-lead@v-openrig-build",
      destinationSession: "dev-a@rig1",
      body: "ordinary seat nudge",
      nudge: true,
    });
    await vi.waitFor(() => { expect(must(h.repo.getById(item.qitemId)).lastNudgeResult).not.toBeNull(); });
    expect(h.sends).toHaveLength(1);
    expect(must(h.sends[0]).session).toBe("dev-a@rig1");
    const fresh = must(h.repo.getById(item.qitemId));
    expect(fresh.lastNudgeResult).not.toMatch(/^gateway-owned/);
    expect(fresh.lastNudgeAttempt).not.toBeNull();
  });

  it("FLOOR: a registered human with a real pane stays pane-bound; only its paneless alias is gateway-routable", async () => {
    h.db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-human', 'rig-1', 'human.founder', 'terminal')").run();
    h.db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES ('sess-human', 'node-human', 'human-founder@rig1')").run();
    h.db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session) VALUES ('binding-human', 'node-human', 'tmux', 'human-founder@rig1')").run();
    const item = await h.repo.create({
      sourceSession: "orch-lead@v-openrig-build",
      destinationSession: "human-founder@rig1",
      body: "pane-backed founder seat",
    });
    await vi.waitFor(() => { expect(must(h.repo.getById(item.qitemId)).lastNudgeResult).not.toBeNull(); });
    expect(h.sends.map((send) => send.session)).toEqual(["human-founder@rig1"]);
    expect(must(h.repo.getById(item.qitemId)).lastNudgeResult).toMatch(/^failed:/);
  });

  it("A SEAT BOUND TO AN HC TERMINAL IS PANE-BOUND: a registered human in an hc terminal rides terminal transport, not the gateway", async () => {
    h.db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-hc', 'rig-1', 'human.founder', 'terminal')").run();
    h.db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES ('sess-hc', 'node-hc', 'human-founder@rig1')").run();
    h.db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session) VALUES ('binding-hc', 'node-hc', 'hc', 'human-founder@rig1')").run();
    const item = await h.repo.create({
      sourceSession: "orch-lead@v-openrig-build",
      destinationSession: "human-founder@rig1",
      body: "hc-backed founder seat",
    });
    await vi.waitFor(() => { expect(must(h.repo.getById(item.qitemId)).lastNudgeResult).not.toBeNull(); });
    expect(h.sends.map((send) => send.session)).toEqual(["human-founder@rig1"]);
    expect(must(h.repo.getById(item.qitemId)).lastNudgeResult).not.toMatch(/^gateway-owned/);
  });

  it("PANELLESS TOPOLOGY IS NOT A TERMINAL: an external_cli-bound registered human stays gateway-routable", async () => {
    h.db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-external', 'rig-1', 'human.founder', 'external')").run();
    h.db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES ('sess-external', 'node-external', 'human-founder@kernel')").run();
    h.db.prepare("INSERT INTO bindings (id, node_id, attachment_type, external_session_name) VALUES ('binding-external', 'node-external', 'external_cli', 'human-founder@kernel')").run();

    const item = await h.repo.create({
      sourceSession: "orch-lead@v-openrig-build",
      destinationSession: "human-founder@kernel",
      body: "founder decision through a known paneless node",
      summary: "Founder decision",
      evidenceRef: EVIDENCE,
    });
    await vi.waitFor(() => { expect(must(h.repo.getById(item.qitemId)).lastNudgeResult).not.toBeNull(); });

    expect(h.sends, "a paneless external_cli binding has no terminal transport").toHaveLength(0);
    expect(must(h.repo.getById(item.qitemId)).lastNudgeResult).toMatch(/^gateway-owned/);
  });

  it("D3 SEAM, STRUCTURAL: one named classification site; the inline external branch is gone from the wake path", () => {
    const repoSource = readFileSync(join(HERE, "../src/domain/queue-repository.ts"), "utf8");
    const resolverPath = join(HERE, "../src/domain/gateway/destination-resolver.ts");
    let resolverSource = "";
    expect(() => { resolverSource = readFileSync(resolverPath, "utf8"); },
      "the single resolver module must exist (gateway/destination-resolver.ts)").not.toThrow();
    expect(resolverSource).toMatch(/export function classifyDestination/);
    // The wake path consults the seam instead of classifying inline:
    expect(repoSource, "no inline external classification in the wake path").not.toMatch(/parseSessionName\(destinationSession\)\.kind === "external"/);
    expect(repoSource).toMatch(/classifyDestination/);
  });
});

describe("OPR.0.5.6.14 — the delivery ledger is universal and consulted", () => {
  let h: ReturnType<typeof makeHarness>;
  beforeEach(() => { h = makeHarness(); });

  function currentEpisode(qitemId: string) {
    const transition = h.repo.transitionLog.latestOwnerNotificationForQitem(mintQitemId(qitemId));
    expect(transition, "fixture must carry a current OWNER notification episode").not.toBeNull();
    return must(transition);
  }

  function currentEpisodeKey(qitemId: string): string {
    return `${qitemId}:${String(currentEpisode(qitemId).transitionId)}`;
  }

  function ageCurrentEpisode(qitemId: string): void {
    const transition = currentEpisode(qitemId);
    h.db.prepare("UPDATE queue_transitions SET ts = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour') WHERE transition_id = ?").run(transition.transitionId);
  }

  function receipt(qitemId: string, outcome: "posted" | "transport-failed", detail: string): void {
    h.repo.update({
      qitemId: mintQitemId(qitemId),
      actorSession: "daemon@kernel",
      transitionNote: `slack-owner-notification-${outcome} notification_key=${currentEpisodeKey(qitemId)} ${detail}`,
    });
  }

  function humanPark(qitemId: string, note: string): Promise<string> {
    h.repo.update({
      qitemId: mintQitemId(qitemId),
      actorSession: "orch-lead@v-openrig-build",
      state: "blocked",
      blockedOn: "human-founder@kernel",
      summary: "Founder decision required",
      evidenceRef: EVIDENCE,
      transitionNote: note,
    });
    return Promise.resolve(currentEpisodeKey(qitemId));
  }

  function memStore() {
    const m: Set<string> = new Set();
    return { load: () => m, mark: (k: string) => { m.add(k); } };
  }

  function deliverHarness(opts?: {
    postStatus?: number;
    postStatuses?: number[];
    attemptedStore?: ReturnType<typeof memStore>;
    onPostedImpl?: (p: unknown, ts: string) => void;
    onTransportFailed?: (p: unknown, cls: string, detail: string) => void;
  }) {
    const posts: string[] = [];
    const logs: string[] = [];
    const postedTexts: { text: string; ts: string }[] = [];
    const postStatuses = [...(opts?.postStatuses ?? [])];
    const transport = slackTransportFromFetch((url: string, init?: RequestInit): Promise<Response> => {
      if (url.includes("chat.postMessage")) {
        posts.push(url);
        const postStatus = postStatuses.shift() ?? opts?.postStatus ?? 200;
        if (postStatus !== 200) return Promise.resolve(new Response("err", { status: postStatus }));
        // Slack truthfulness: a 200-posted message EXISTS in the channel and
        // must appear in later reconcile scans (that is the whole repair story).
        try {
          const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { text?: string };
          postedTexts.push({ text: (body.text ?? ""), ts: "1234.5678" });
        } catch { /* non-JSON body: scan stays empty */ }
        return Promise.resolve(new Response(JSON.stringify({ ok: true, ts: "1234.5678", channel: "C1" }), { status: 200, headers: { "content-type": "application/json" } }));
      }
      // reconcile scans see what was actually posted
      return Promise.resolve(new Response(JSON.stringify({ ok: true, messages: postedTexts }), { status: 200, headers: { "content-type": "application/json" } }));
    });
    const attempted = opts?.attemptedStore ?? memStore();
    const delivered = memStore();
    const outboundSeen = memStore();
    type SlackDeliverOpts = Parameters<typeof subsystemSlackDeliver>[0];
    const deliver = subsystemSlackDeliver(stubOf<SlackDeliverOpts>({
      botToken: "xoxb-t",
      channel: "C1",
      sourceLabel: "test",
      attempted: stubOf<SlackDeliverOpts["attempted"]>(attempted),
      delivered: stubOf<SlackDeliverOpts["delivered"]>(delivered),
      outboundSeen: stubOf<SlackDeliverOpts["outboundSeen"]>(outboundSeen),
      transport,
      log: (message: string) => logs.push(message),
      onPosted: opts?.onPostedImpl ?? (() => { return; }),
      // OPR.0.5.6.14: the transport-failure receipt callback (RED: does not exist).
      onTransportFailed: opts?.onTransportFailed,
    }));
    return { deliver, posts, attempted, delivered, logs };
  }

  type DeliverArg = Parameters<ReturnType<typeof subsystemSlackDeliver>>[0];
  const DECISION = (qitemId: string): DeliverArg => stubOf<DeliverArg>({
    decisionId: `dec-${qitemId}`,
    entityBindingRef: "human-founder@external",
    payload: {
      qitemId: mintQitemId(qitemId),
      summary: "s",
      body: "b",
      destinationSession: "human-founder@external",
      sourceSession: "orch-lead@v-openrig-build",
    },
  });

  it("TRANSPORT FAILURE WRITES THE LEDGER: a failed post invokes the transport-failed receipt callback with the error", async () => {
    const failures: { cls: string; detail: string }[] = [];
    const { deliver } = deliverHarness({
      postStatus: 500,
      onTransportFailed: (_p, cls, detail) => failures.push({ cls, detail }),
    });
    const out = await deliver(DECISION("q-tf-1"));
    expect(out.ok).toBe(false);
    expect(failures, "the row ledger learns about the transport failure").toHaveLength(1);
    expect(must(failures[0]).cls).toMatch(/http-500|transport/);
  });

  it("TRANSPORT FAILURE RECEIPT REPAIRS: a throwing ledger write is restored before a later successful post", async () => {
    let failureReceiptCalls = 0;
    let throwOnce = true;
    const ledger: string[] = [];
    const { deliver, posts } = deliverHarness({
      postStatuses: [500, 200],
      onTransportFailed: (_p, cls) => {
        failureReceiptCalls++;
        if (throwOnce) { throwOnce = false; throw new Error("SQLITE_BUSY: failure receipt write failed"); }
        ledger.push(`failed:${cls}`);
      },
      onPostedImpl: () => ledger.push("posted"),
    });

    expect((await deliver(DECISION("q-tf-repair"))).ok).toBe(false);
    expect((await deliver(DECISION("q-tf-repair"))).ok).toBe(true);
    expect(ledger, "the failed outcome is durable before the later successful outcome").toEqual(["failed:http-500", "posted"]);
    expect(posts).toHaveLength(2);
    expect(failureReceiptCalls).toBe(2);
  });

  it("PENDING RECEIPT STORE FAILURE CANNOT SUPPRESS A HEALTHY AUTHORITATIVE LEDGER WRITE", async () => {
    const attemptedIds: Set<string> = new Set();
    const attemptedStore = {
      load: () => attemptedIds,
      mark: (key: string) => {
        if (key.includes("::transport-failure-receipt::")) {
          throw new Error("ENOSPC: pending receipt append failed");
        }
        attemptedIds.add(key);
      },
    };
    const ledger: string[] = [];
    const { deliver, posts, logs } = deliverHarness({
      postStatuses: [500, 200],
      attemptedStore,
      onTransportFailed: (_p, cls) => ledger.push(`failed:${cls}`),
      onPostedImpl: () => ledger.push("posted"),
    });

    const first = await deliver(DECISION("q-tf-pending-store"));
    const second = await deliver(DECISION("q-tf-pending-store"));
    expect({
      firstClass: first.ok ? null : first.class,
      secondOk: second.ok,
      ledger,
      posts: posts.length,
      claimedRetained: logs.some((message) => message.includes("retained")),
    }).toEqual({
      firstClass: "http-500",
      secondOk: true,
      ledger: ["failed:http-500", "posted"],
      posts: 2,
      claimedRetained: false,
    });
  });

  it.each([false, true])("names receipt backup failure without inventing a missing error detail: %s", async (missingDetail) => {
    const attemptedIds: Set<string> = new Set();
    const attemptedStore = {
      load: () => attemptedIds,
      mark: (key: string) => {
        if (key.includes("::transport-failure-receipt::")) {
          const error = new Error("backup unavailable");
          if (missingDetail) Object.assign(error, { message: undefined });
          throw error;
        }
        attemptedIds.add(key);
      },
    };
    const { deliver, posts, logs } = deliverHarness({
      postStatus: 500, attemptedStore, onTransportFailed: () => { throw new Error("ledger unavailable"); },
    });
    const result = await deliver(DECISION("q-tf-missing-detail"));
    expect(result).toMatchObject({ ok: false, class: "receipt-failed" });
    expect(posts).toHaveLength(1);
    const suffix = missingDetail ? "; details unavailable" : ": backup unavailable";
    expect(logs).toContain(`transport-failed receipt backup FAILED for q-tf-missing-detail${suffix} — authoritative row write still attempted`);
    expect(logs).toContain(`transport-failed receipt write FAILED for q-tf-missing-detail: ledger unavailable — NOT retained; backup failed first${suffix}`);
  });

  it("THE 8f291c37 SHAPE DIES BY REPAIR: a receipt write that throws after a successful post is retained cleanly, then repaired on the next tick with exactly one post", async () => {
    let receiptCalls = 0;
    let throwOnce = true;
    const receipts: string[] = [];
    const { deliver, posts } = deliverHarness({
      onPostedImpl: (_p, ts) => {
        receiptCalls++;
        if (throwOnce) { throwOnce = false; throw new Error("SQLITE_BUSY: receipt write failed"); }
        receipts.push(ts);
      },
    });
    const first = await deliver(DECISION("q-rc-1"));
    expect(first.ok, "a post-then-receipt-crash is a clean RETAINED outcome, never an escaped throw").toBe(false);
    // next tick: replay the same decision — reconcile-by-marker path or idempotent redelivery
    const second = await deliver(DECISION("q-rc-1"));
    expect(second.ok).toBe(true);
    expect(receipts, "the receipt lands on repair").toHaveLength(1);
    expect(posts, "the human is never double-notified by the repair").toHaveLength(1);
    expect(receiptCalls).toBe(2);
  });

  it("UNDELIVERED TELLS THE TRUTH from the ledger, not the nudge literal (the 34a6ad0b contradiction dies)", async () => {
    // Row A: gateway-routed, POSTED (receipt transition present) but nudge literal failed.
    const a = await h.repo.create({ sourceSession: "s@r", destinationSession: "human-founder@external", body: "a", summary: "a", evidenceRef: EVIDENCE, nudge: false });
    h.db.prepare("UPDATE queue_items SET last_nudge_result = 'failed: stale poison literal', last_nudge_attempt = datetime('now') WHERE qitem_id = ?").run(a.qitemId);
    receipt(a.qitemId, "posted", "level=ALERT kind=unclassified message_ts=111.22 thread_ts=111.22");
    // Row B: gateway-routed, TRANSPORT-FAILED transition.
    const b = await h.repo.create({ sourceSession: "s@r", destinationSession: "human-founder@external", body: "b", summary: "b", evidenceRef: EVIDENCE, nudge: false });
    receipt(b.qitemId, "transport-failed", "class=http-500 error=internal-server-error");
    // Row C: gateway-routed, NO receipt, older than the post window.
    const c = await h.repo.create({ sourceSession: "s@r", destinationSession: "human-founder@external", body: "c", summary: "c", evidenceRef: EVIDENCE, nudge: false });
    ageCurrentEpisode(c.qitemId);

    const und = h.repo.findUndelivered({});
    const ids = und.map((u) => u.qitemId);
    expect(ids, "a POSTED row is never undelivered, whatever the nudge leg says").not.toContain(a.qitemId);
    expect(ids, "a transport-failed row IS undelivered").toContain(b.qitemId);
    expect(ids, "a receiptless gateway row past the post window is undelivered (never-posted)").toContain(c.qitemId);
    const byId = new Map(und.map((u) => [u.qitemId, u]));
    const failureClass = (row: object | undefined): string | undefined =>
      row ? ((Reflect.get(row, "deliveryFailureClass") ?? Reflect.get(row, "deliveryClass")) as string | undefined) : undefined;
    expect(failureClass(byId.get(b.qitemId)), "class names the gateway error").toMatch(/transport-failed/);
    expect(failureClass(byId.get(c.qitemId))).toMatch(/never-posted/);
  });

  it("CURRENT EPISODE WINS: an old posted receipt cannot mask a later failed human-park episode", async () => {
    const row = await h.repo.create({ sourceSession: "s@r", destinationSession: "orch-lead@v-openrig-build", body: "ask", nudge: false });
    const firstKey = await humanPark(row.qitemId, "episode A");
    receipt(row.qitemId, "posted", "message_ts=100.1 thread_ts=100.1");
    h.repo.update({ qitemId: row.qitemId, actorSession: "orch-lead@v-openrig-build", state: "in-progress", transitionNote: "episode A consumed" });
    const secondKey = await humanPark(row.qitemId, "episode B");
    expect(secondKey).not.toBe(firstKey);
    receipt(row.qitemId, "transport-failed", "class=http-500 error=episode-b-needle");

    expect(h.repo.deliveryOutcomeFor(row.qitemId)).toMatchObject({ outcome: "transport-failed" });
    const failed = h.repo.findUndelivered({}).find((item) => item.qitemId === row.qitemId) as
      | { deliveryFailureDetail?: string }
      | undefined;
    expect(failed?.deliveryFailureDetail, "the consumer preserves the gateway's actual error evidence").toContain("episode-b-needle");
    expect(h.repo.getById(row.qitemId)?.deliveryFailureDetail, "the queue show/--verify row face preserves that same error evidence").toContain("episode-b-needle");
  });

  it("REGISTRY UNREADABLE IS INDETERMINATE: it cannot revive episode A posted over episode B failed", async () => {
    let registryReadable = true;
    h = makeHarness({ registryReadable: () => registryReadable });
    const row = await h.repo.create({ sourceSession: "s@r", destinationSession: "orch-lead@v-openrig-build", body: "ask", nudge: false });
    await humanPark(row.qitemId, "episode A");
    receipt(row.qitemId, "posted", "message_ts=300.1 thread_ts=300.1");
    h.repo.update({ qitemId: row.qitemId, actorSession: "orch-lead@v-openrig-build", state: "in-progress", transitionNote: "episode A consumed" });
    await humanPark(row.qitemId, "episode B");
    receipt(row.qitemId, "transport-failed", "class=http-500 error=episode-b-registry-needle");
    registryReadable = false;

    const surfaced = h.repo.findUndelivered({}).some((item) => item.qitemId === row.qitemId);
    expect({ outcome: h.repo.deliveryOutcomeFor(row.qitemId)?.outcome ?? null, surfaced }).toEqual({
      outcome: null,
      surfaced: false,
    });
  });

  it("CONSUMED EPISODE CLEARS: a resumed nonhuman row cannot inherit its old failed human-park receipt", async () => {
    const row = await h.repo.create({ sourceSession: "s@r", destinationSession: "orch-lead@v-openrig-build", body: "ask", nudge: false });
    await humanPark(row.qitemId, "episode A");
    receipt(row.qitemId, "transport-failed", "class=http-500 error=episode-a-consumed");
    h.repo.update({ qitemId: row.qitemId, actorSession: "orch-lead@v-openrig-build", state: "in-progress", transitionNote: "episode A consumed" });

    const surfaced = h.repo.findUndelivered({}).some((item) => item.qitemId === row.qitemId);
    expect({ outcome: h.repo.deliveryOutcomeFor(row.qitemId)?.outcome ?? null, surfaced }).toEqual({
      outcome: null,
      surfaced: false,
    });
  });

  it("CURRENT EPISODE WINDOW: receiptless re-parks and direct no-nudge humans become never-posted from episode time", async () => {
    const parked = await h.repo.create({ sourceSession: "s@r", destinationSession: "orch-lead@v-openrig-build", body: "ask", nudge: false });
    await humanPark(parked.qitemId, "episode A");
    receipt(parked.qitemId, "posted", "message_ts=200.1 thread_ts=200.1");
    h.repo.update({ qitemId: parked.qitemId, actorSession: "orch-lead@v-openrig-build", state: "in-progress", transitionNote: "episode A consumed" });
    const secondKey = await humanPark(parked.qitemId, "episode B");
    h.repo.update({ qitemId: parked.qitemId, actorSession: "watchdog@system", transitionNote: "unchanged wake" });
    expect(currentEpisodeKey(parked.qitemId), "an unchanged wake stays inside episode B").toBe(secondKey);
    ageCurrentEpisode(parked.qitemId);

    const direct = await h.repo.create({
      sourceSession: "s@r",
      destinationSession: "human-founder@external",
      body: "direct no-nudge human",
      summary: "direct",
      evidenceRef: EVIDENCE,
      nudge: false,
    });
    ageCurrentEpisode(direct.qitemId);

    expect(h.repo.deliveryOutcomeFor(parked.qitemId)).toMatchObject({ outcome: "never-posted" });
    const undelivered = h.repo.findUndelivered({});
    expect(undelivered.find((item) => item.qitemId === parked.qitemId)?.deliveryOutcome).toBe("never-posted");
    expect(undelivered.find((item) => item.qitemId === direct.qitemId)?.deliveryOutcome).toBe("never-posted");
  });

  it("THE ROW FACE READS DELIVERY: gateway-routed rows surface posted/transport-failed/never-posted; pane-bound rows keep their exact keys", async () => {
    const posted = await h.repo.create({ sourceSession: "s@r", destinationSession: "human-founder@external", body: "p", summary: "p", evidenceRef: EVIDENCE, nudge: false });
    receipt(posted.qitemId, "posted", "level=ALERT kind=unclassified message_ts=222.33 thread_ts=222.33");
    const face = h.repo.getById(posted.qitemId);
    expect(face?.deliveryOutcome, "a posted gateway row answers 'did it reach them' in one read").toMatch(/posted/);
    const listFace = h.repo.list({ limit: 100 }).find((item) => item.qitemId === posted.qitemId);
    expect(listFace?.deliveryOutcome, "list and show project the same row-ledger verdict").toBe("posted");

    const pane = await h.repo.create({ sourceSession: "s@r", destinationSession: "dev-a@rig1", body: "n", nudge: true });
    const paneFace = h.repo.getById(pane.qitemId);
    expect(paneFace?.deliveryOutcome ?? null, "pane-bound rows carry no gateway delivery outcome (no key lies)").toBeNull();
  });

  it("UNDELIVERED LIMIT IS HONEST: posted rows cannot consume the window and hide a later gateway failure", async () => {
    const posted = await h.repo.create({ sourceSession: "s@r", destinationSession: "human-founder@external", body: "p", summary: "p", evidenceRef: EVIDENCE, nudge: false });
    receipt(posted.qitemId, "posted", "level=ALERT kind=unclassified message_ts=444.55 thread_ts=444.55");
    const failed = await h.repo.create({ sourceSession: "s@r", destinationSession: "human-founder@external", body: "f", summary: "f", evidenceRef: EVIDENCE, nudge: false });
    receipt(failed.qitemId, "transport-failed", "class=http-500 error=failed");
    expect(h.repo.findUndelivered({ limit: 1 }).map((item) => item.qitemId)).toEqual([failed.qitemId]);
  });

  it("FLOOR: the receipt-bound episode dedupe stands — a second identical receipt write is a no-op", async () => {
    const row = await h.repo.create({ sourceSession: "s@r", destinationSession: "human-founder@external", body: "d", summary: "d", evidenceRef: EVIDENCE, nudge: false });
    const key = currentEpisodeKey(row.qitemId);
    const note = "slack-owner-notification-posted notification_key=" + key + " level=ALERT kind=unclassified message_ts=333.44 thread_ts=333.44";
    h.repo.update({ qitemId: row.qitemId, actorSession: "daemon@kernel", transitionNote: note });
    expect(h.repo.transitionLog.hasOwnerNotificationReceipt(row.qitemId, key), "the receipt suppresses the repeat").toBe(true);
  });
});

// #1029 — the single-row read carries the resolver's own routing decision, so a reader such as
// `rig queue create --verify` never has to guess a registered person's alias from its
// spelling, even when no wake result exists yet (--no-nudge). getById itself stays unchanged.
describe("GET /api/queue/:qitemId carries the destination class", () => {
  const MIKE: HumanFragment = { ...FOUNDER_FRAGMENT, entityId: "mike", displayName: "Mike", address: "mike@external" };

  it.each([
    ["dev-a@rig1", "pane-bound"],
    ["mike@kernel", "gateway-routable"],
    ["human-founder@kernel", "gateway-routable"],
    ["founder@external", "gateway-routable"],
    ["revieweer@rig1", "unroutable"],
    ["human@kernel", "local-human-inbox"],
  ] as const)("%s reads as %s on a --no-nudge row", async (destinationSession, destinationClass) => {
    const h = makeHarness({ entities: () => [FOUNDER_FRAGMENT, MIKE] });
    const app = new Hono();
    app.use("*", async (c, next) => { setContextValue(c, "queueRepo", h.repo); await next(); });
    app.route("/api/queue", queueRoutes());
    const item = await h.repo.create({
      sourceSession: "dev-a@rig1", destinationSession, nudge: false,
      summary: "Routing", evidenceRef: EVIDENCE, body: "b",
    });
    const res = await app.request(`/api/queue/${item.qitemId}`);
    expect(res.status).toBe(200);
    const row = await res.json() as Record<string, unknown>;
    expect(row["lastNudgeResult"]).toBeNull();
    expect(row["destinationClass"]).toBe(destinationClass);
    expect(h.repo.getById(item.qitemId)).not.toHaveProperty("destinationClass");
    expect(h.sends).toHaveLength(0);
    h.db.close();
  });
});

// #1029 follow-up — the single-row read also carries the owner-notification level the Slack
// selector keys on, so `--verify` keeps the Slack wait for a registered person who also has a pane.
describe("GET /api/queue/:qitemId carries the owner notification level", () => {
  const PANE_PERSON: HumanFragment = { ...FOUNDER_FRAGMENT, entityId: "dev-a", displayName: "Dev A", address: "dev-a@external" };

  it.each([
    ["a registered person with a pane", "dev-a@rig1", [FOUNDER_FRAGMENT, PANE_PERSON], "pane-bound", "ALERT"],
    ["a seat with a pane and no registration", "dev-a@rig1", [FOUNDER_FRAGMENT], "pane-bound", null],
    ["a registered person's alias", "human-founder@kernel", [FOUNDER_FRAGMENT], "gateway-routable", "ALERT"],
  ] as const)("%s reads level %s", async (_label, destinationSession, entities, destinationClass, level) => {
    const h = makeHarness({ entities: () => [...entities] });
    const app = new Hono();
    app.use("*", async (c, next) => { setContextValue(c, "queueRepo", h.repo); await next(); });
    app.route("/api/queue", queueRoutes());
    const item = await h.repo.create({
      sourceSession: "dev-a@rig1", destinationSession, nudge: false,
      summary: "Routing", evidenceRef: EVIDENCE, body: "b",
    });
    const row = await (await app.request(`/api/queue/${item.qitemId}`)).json() as Record<string, unknown>;
    expect(row["destinationClass"]).toBe(destinationClass);
    expect(row["ownerNotificationLevel"]).toBe(level);
    expect(h.repo.getById(item.qitemId)).not.toHaveProperty("ownerNotificationLevel");
    h.db.close();
  });
  it("a pane-bound registered person's row reaches the Slack selector, and its receipt shows on the row read", async () => {
    const h = makeHarness({ entities: () => [FOUNDER_FRAGMENT, PANE_PERSON] });
    const app = new Hono();
    app.use("*", async (c, next) => { setContextValue(c, "queueRepo", h.repo); await next(); });
    app.route("/api/queue", queueRoutes());
    const item = await h.repo.create({
      sourceSession: "s@r", destinationSession: "dev-a@rig1", nudge: false,
      summary: "Decide", evidenceRef: EVIDENCE, body: "b",
    });
    const alerts = await makeQueuePorts(h.repo, { loadHumanRegistry: () => ({ ok: true, entities: [FOUNDER_FRAGMENT, PANE_PERSON] }) }).listHumanAlerts({});
    expect(alerts.map((a) => a.qitemId)).toContain(item.qitemId);
    const owner = must(h.repo.transitionLog.latestOwnerNotificationForQitem(item.qitemId));
    h.repo.update({
      qitemId: item.qitemId, actorSession: "daemon@kernel",
      transitionNote: `slack-owner-notification-posted notification_key=${item.qitemId}:${String(owner.transitionId)} level=ALERT kind=unclassified message_ts=1.1 thread_ts=1.1`,
    });
    const row = await (await app.request(`/api/queue/${item.qitemId}`)).json() as Record<string, unknown>;
    expect(row).toMatchObject({ destinationClass: "pane-bound", ownerNotificationLevel: "ALERT", deliveryOutcome: "posted" });
    h.db.close();
  });
});
