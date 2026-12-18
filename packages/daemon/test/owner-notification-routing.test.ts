import { clockReading } from "./helpers/clock-reading.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { slackTransportFromFetch } from "../src/adapters/slack-http-transport.js";
import { SqliteThreadSeatMappings } from "../src/adapters/sqlite-thread-seat-mappings.js";
import { nodeStateFs } from "../src/adapters/node-slack-state-files.js";
import { nodeDispatchBufferFiles } from "../src/adapters/node-dispatch-buffer-files.js";
import { nodeHumanRegistryFiles } from "../src/adapters/node-human-registry-files.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import * as transitionModule from "../src/domain/queue-transition-log.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { filterHumanAlerts, makeQueuePorts, type QueueItem } from "../src/domain/gateway/slack/queue-access.js";
import { SlackOutboundDriver } from "../src/domain/gateway/slack/outbound-driver.js";
import { DEFAULT_CONFIG, loadConfig, saveConfig } from "../src/adapters/node-slack-config-files.js";
import { SeenStore, DeadLetterStore } from "../src/domain/gateway/slack/state-store.js";
import { buildSlackGatewayWire, makeHumanReplyResolver } from "./helpers/slack-gateway-files.js";
import { DispatchBuffer } from "../src/domain/gateway/dispatch-buffer.js";
import { OUTBOUND_OP } from "../src/domain/gateway/slack/outbound-driver.js";
import { resolveSlackHandle } from "../src/domain/gateway/human-registry.js";
import { ThreadSeatMap } from "../src/domain/gateway/slack/thread-seat-map.js";
import { makeThreadRouteResolver } from "../src/domain/gateway/slack/thread-routing.js";
import { InboundRouter, type SlackEvent } from "../src/domain/gateway/slack/inbound.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteMissionControlWriteStore } from "../src/adapters/sqlite-mission-control-write-store.js";
import { must } from "./helpers/must.js";

const registry = {
  ok: true as const,
  entities: [{
    entityId: "human-founder",
    class: "human" as const,
    displayName: "Founder",
    address: "human-founder@external",
    connectorBindings: [{
      kind: "slack" as const,
      connectorRef: "primary",
      secretsRef: "env:SLACK_BOT_TOKEN",
      role: "primary" as const,
      handle: "UFOUNDER",
    }],
    prefs: { deliveryClass: "A" as const },
  }],
};

function ensureFinalColumns(db: Database.Database): void {
  for (const table of ["queue_transitions", "queue_transitions_archive"]) {
    const names = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((r) => r.name));
    if (!names.has("owner_notification_kind")) db.exec(`ALTER TABLE ${table} ADD COLUMN owner_notification_kind TEXT`);
    if (!names.has("owner_notification_level")) db.exec(`ALTER TABLE ${table} ADD COLUMN owner_notification_level TEXT`);
  }
}

function levels(): readonly string[] | undefined {
  return transitionModule.OWNER_NOTIFICATION_LEVELS;
}

describe("S14 owner notifications — system notices, not remembered tags", () => {
  function requireNotificationKey<T extends { notificationKey?: string | null | undefined }>(
    notification: T | undefined, label: "alert" | "notice",
  ): { notification: T; key: string } {
    if (notification?.notificationKey === undefined || notification.notificationKey === null) throw new Error(`${label} notification key missing`);
    return { notification, key: notification.notificationKey };
  }

  it("refuses missing notification keys in both fixture paths", () => {
    expect(() => requireNotificationKey(undefined, "alert")).toThrow("alert notification key missing");
    expect(() => requireNotificationKey({ notificationKey: null }, "alert")).toThrow("alert notification key missing");
    expect(() => requireNotificationKey(undefined, "notice")).toThrow("notice notification key missing");
    expect(() => requireNotificationKey({ notificationKey: null }, "notice")).toThrow("notice notification key missing");
    expect(requireNotificationKey({ notificationKey: "key" }, "notice").key).toBe("key");
  });
  let db: Database.Database;
  let bus: EventBus;
  let repo: ComposedQueueRepository;
  let home: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    ensureFinalColumns(db); // final test bytes can run against the pristine pre-076 base
    bus = new EventBus(new SqliteRigEventLog(db));
    repo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, loadHumanRegistry: () => registry });
    home = mkdtempSync(join(tmpdir(), "s14-owner-notify-"));
  });

  afterEach(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("defines one ordered OWNER vocabulary, archive parity, and the ordinary/direct-human matrix", async () => {
    expect(levels()).toEqual(["RECORD", "NOTICE", "ALERT"]);
    expect(ALL_MIGRATIONS.map(({ name }) => name)).toContain("076_owner_notification_levels.sql");
    for (const table of ["queue_transitions", "queue_transitions_archive"]) {
      const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((r) => r.name);
      expect(columns).toContain("owner_notification_kind");
      expect(columns).toContain("owner_notification_level");
    }

    const ordinary = await repo.create({ sourceSession: "a@rig", destinationSession: "b@rig", body: "ordinary", nudge: false });
    expect(db.prepare(
      "SELECT owner_notification_kind, owner_notification_level FROM queue_transitions WHERE qitem_id=? ORDER BY transition_id DESC LIMIT 1",
    ).get(ordinary.qitemId)).toEqual({ owner_notification_kind: null, owner_notification_level: null });

    const direct = await repo.create({
      sourceSession: "orch-lead@v-openrig-build",
      destinationSession: "human-founder@kernel",
      body: "direct decision",
      summary: "Direct founder decision",
      evidenceRef: "/proof/direct.md",
      nudge: false,
    });
    expect(db.prepare(
      "SELECT owner_notification_kind, owner_notification_level FROM queue_transitions WHERE qitem_id=? ORDER BY transition_id DESC LIMIT 1",
    ).get(direct.qitemId)).toEqual({ owner_notification_kind: "human-required", owner_notification_level: "ALERT" });

    const handed = await repo.handoff({
      qitemId: ordinary.qitemId,
      fromSession: "b@rig",
      toSession: "human-founder@kernel",
      body: "handoff decision",
      summary: "Handoff founder decision",
      evidenceRef: "/proof/handoff.md",
      nudge: false,
    });
    expect(db.prepare(
      "SELECT owner_notification_kind, owner_notification_level FROM queue_transitions WHERE qitem_id=? ORDER BY transition_id DESC LIMIT 1",
    ).get(handed.created.qitemId)).toEqual({ owner_notification_kind: "human-required", owner_notification_level: "ALERT" });
  });

  it("defaults to posting NOTICE and interrupting ALERT, refuses an unknown level, and has no tag classifier", () => {
    const cfg = loadConfig(home);
    expect(cfg.minimumLevelThatPosts).toBe("NOTICE");
    expect(cfg.minimumLevelThatInterrupts).toBe("ALERT");
    expect(DEFAULT_CONFIG).not.toHaveProperty("alertTag");
    writeFileSync(join(home, "slack-connector.json"), JSON.stringify({ ...DEFAULT_CONFIG, alertTag: "founder-alert" }));
    expect(loadConfig(home)).not.toHaveProperty("alertTag");
    const legacyFilterOpts = JSON.parse('{"alertTag":"founder-alert","minimumLevel":"NOTICE"}') as Parameters<typeof filterHumanAlerts>[1];
    expect(filterHumanAlerts([{
      qitemId: mintQitemId("qitem-legacy-tag"),
      destinationSession: "human-founder@external",
      tags: ["founder-alert"],
      state: "pending",
    }], legacyFilterOpts)).toEqual([]);
    const badCfg = JSON.parse(JSON.stringify({ ...DEFAULT_CONFIG, minimumLevelThatPosts: "LOUD" })) as Parameters<typeof saveConfig>[0];
    expect(() => saveConfig(badCfg, home)).toThrow(/minimumLevelThatPosts.*RECORD.*NOTICE.*ALERT/i);
  });

  it("routes the live human-blocker shape once, resolves aliases, and returns replies to the row owner", async () => {
    const row = await repo.create({
      sourceSession: "dev-qa@v-openrig-build",
      destinationSession: "orch-lead@v-openrig-build",
      body: "two founder decisions remain",
      priority: "critical",
      tier: "deep",
      tags: ["founder-gated"],
      nudge: false,
    });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "orch-lead@v-openrig-build",
      state: "blocked",
      blockedOn: "human-founder@kernel",
      summary: "Founder decision required",
      evidenceRef: "/proof/SPEC.md",
      transitionNote: "parked with exact continuation",
    });

    const parked = db.prepare(
      "SELECT transition_id, owner_notification_kind, owner_notification_level FROM queue_transitions WHERE qitem_id=? ORDER BY transition_id DESC LIMIT 1",
    ).get(row.qitemId) as Record<string, unknown>;
    expect(parked).toMatchObject({ owner_notification_kind: "human-required", owner_notification_level: "ALERT" });

    const ports = makeQueuePorts(repo, { loadHumanRegistry: () => registry });
    const first = await ports.listHumanAlerts({ minimumLevel: "NOTICE" });
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      qitemId: row.qitemId,
      destinationSession: "human-founder@external",
      sourceSession: "orch-lead@v-openrig-build",
      ownerNotificationLevel: "ALERT",
    });
    expect(must(first[0]).notificationKey).toContain(`${row.qitemId}:`);

    const seen = new SeenStore(join(home, "seen.jsonl"), nodeStateFs, clockReading(() => new Date()));
    seen.mark(must(must(first[0]).notificationKey), "posted");
    repo.update({ qitemId: row.qitemId, actorSession: "watchdog@system", transitionNote: "unchanged 15m park wake" });
    const unchanged = await ports.listHumanAlerts({ minimumLevel: "NOTICE" });
    expect(must(unchanged[0]).notificationKey).toBe(must(first[0]).notificationKey);
    const quiet = new SlackOutboundDriver({ bufferFiles: nodeDispatchBufferFiles,
      home,
      queue: { listHumanAlerts() { return Promise.resolve(unchanged); } },
      seen,
      filter: { minimumLevel: "NOTICE" },
      dispatch: () => ({ ok: true as const, decisionId: "dec-1" }),
    });
    expect((await quiet.sweepOnce()).fresh).toBe(0);

    repo.update({ qitemId: row.qitemId, actorSession: "orch-lead@v-openrig-build", state: "in-progress", transitionNote: "decision consumed" });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "orch-lead@v-openrig-build",
      state: "blocked",
      blockedOn: "human-founder@kernel",
      transitionNote: "a distinct later founder decision",
    });
    const reparks = await ports.listHumanAlerts({ minimumLevel: "NOTICE" });
    expect(must(reparks[0]).notificationKey).not.toBe(must(first[0]).notificationKey);
    const next = new SlackOutboundDriver({ bufferFiles: nodeDispatchBufferFiles,
      home,
      queue: { listHumanAlerts() { return Promise.resolve(reparks); } },
      seen,
      filter: { minimumLevel: "NOTICE" },
      dispatch: () => ({ ok: true as const, decisionId: "dec-1" }),
    });
    expect((await next.sweepOnce()).fresh).toBe(1);
  });

  it("classifies the dedicated queue resolve act as NOTICE without re-reading its prose", async () => {
    const row = await repo.create({
      sourceSession: "dev-qa@v-openrig-build",
      destinationSession: "orch-lead@v-openrig-build",
      body: "await decision",
      nudge: false,
    });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "orch-lead@v-openrig-build",
      state: "blocked",
      blockedOn: "human-founder@kernel",
      summary: "Choose A or B",
      evidenceRef: "/proof/decision.md",
      transitionNote: "parked",
    });
    const contract = new MissionControlWriteContract({ clock: clockReading(() => new Date()), store: new SqliteMissionControlWriteStore({
      db,
      eventBus: bus,
      queueRepo: repo,
      actionLog: new MissionControlActionLog(new SqliteMissionControlActionStore(db)),
    }), queueRepo: repo });
    await contract.act({
      verb: "resolve",
      qitemId: row.qitemId,
      actorSession: "human-founder@kernel",
      decision: "Choose A",
      notify: false,
    });

    const resolved = db.prepare(
      "SELECT owner_notification_kind, owner_notification_level FROM queue_transitions WHERE qitem_id=? ORDER BY transition_id DESC LIMIT 1",
    ).get(row.qitemId) as Record<string, unknown>;
    expect(resolved).toEqual({ owner_notification_kind: "human-decision-resolved", owner_notification_level: "NOTICE" });

    const ports = makeQueuePorts(repo, { loadHumanRegistry: () => registry });
    const notices = await ports.listHumanAlerts({ minimumLevel: "NOTICE" });
    expect(notices).toEqual([
      expect.objectContaining({
        qitemId: row.qitemId,
        destinationSession: "human-founder@external",
        sourceSession: "orch-lead@v-openrig-build",
        ownerNotificationLevel: "NOTICE",
      }),
    ] satisfies QueueItem[]);
  });

  it("writes a same-row receipt for root and threaded posts; ALERT interrupts while NOTICE stays quiet", async () => {
    const row = await repo.create({
      sourceSession: "dev-qa@v-openrig-build",
      destinationSession: "orch-lead@v-openrig-build",
      body: "await decision",
      nudge: false,
    });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "orch-lead@v-openrig-build",
      state: "blocked",
      blockedOn: "human-founder@kernel",
      summary: "Choose A or B",
      evidenceRef: "/proof/decision.md",
      transitionNote: "parked",
    });
    const ports = makeQueuePorts(repo, { loadHumanRegistry: () => registry });
    const [rawAlert] = await ports.listHumanAlerts({ minimumLevel: "NOTICE" });
    expect(rawAlert).toBeDefined();
    const { notification: alert, key: alertKey } = requireNotificationKey(rawAlert, "alert");

    const secrets = join(home, "slack.env");
    writeFileSync(secrets, "SLACK_BOT_TOKEN=xox" + "b-EXAMPLE-fake\n", { mode: 0o600 });
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-OWNER", secretsEnvFile: secrets }, home);
    const posts: Record<string, unknown>[] = [];
    const wire = buildSlackGatewayWire({ clock: clockReading(() => new Date()), bufferFiles: nodeDispatchBufferFiles, stateFiles: nodeStateFs, humanFiles: nodeHumanRegistryFiles, credentialFiles: TMP_CREDENTIAL_FILES, env: {},
      home,
      queueRepo: repo,
      registry: { loadHumanRegistry: () => registry, resolveSlackHandle },
      outboundIntervalMs: 60_000,
      transport: slackTransportFromFetch((_url, init) => {
        posts.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>);
        return Promise.resolve(new Response(JSON.stringify({ ok: true, ts: `1724.000${String(posts.length)}` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }));
      }),
    });
    try {
      wire.startServices?.();
      expect(wire.dispatcher.dispatch(OUTBOUND_OP, must(alert.destinationSession), alert)).toMatchObject({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(JSON.stringify(posts[0])).toContain("<@UFOUNDER>");
      expect(await ports.listHumanAlerts({ minimumLevel: "NOTICE" })).toEqual([]);

      const contract = new MissionControlWriteContract({ clock: clockReading(() => new Date()), store: new SqliteMissionControlWriteStore({
        db,
        eventBus: bus,
        queueRepo: repo,
        actionLog: new MissionControlActionLog(new SqliteMissionControlActionStore(db)),
      }), queueRepo: repo });
      await contract.act({
        verb: "resolve",
        qitemId: row.qitemId,
        actorSession: "human-founder@kernel",
        decision: "Choose A",
        notify: false,
      });
      const [rawNotice] = await ports.listHumanAlerts({ minimumLevel: "NOTICE" });
      expect(rawNotice?.ownerNotificationLevel).toBe("NOTICE");
      const { notification: notice, key: noticeKey } = requireNotificationKey(rawNotice, "notice");
      expect(wire.dispatcher.dispatch(OUTBOUND_OP, must(notice.destinationSession), notice)).toMatchObject({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(JSON.stringify(posts[1])).not.toContain("<@UFOUNDER>");
      expect(await ports.listHumanAlerts({ minimumLevel: "NOTICE" })).toEqual([]);

      const receipts = repo.listTransitions(row.qitemId).filter((transition) =>
        transition.transitionNote?.startsWith("slack-owner-notification-posted "),
      );
      expect(receipts).toHaveLength(2);
      expect(must(receipts[0]).transitionNote).toContain(`notification_key=${alertKey}`);
      expect(must(receipts[1]).transitionNote).toContain(`notification_key=${noticeKey}`);
    } finally {
      wire.stop();
    }
  });

  it("retains and replays an ok response without a message timestamp before writing the row receipt", async () => {
    const row = await repo.create({
      sourceSession: "dev-qa@v-openrig-build",
      destinationSession: "orch-lead@v-openrig-build",
      body: "await decision",
      nudge: false,
    });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "orch-lead@v-openrig-build",
      state: "blocked",
      blockedOn: "human-founder@kernel",
      summary: "Choose A or B",
      evidenceRef: "/proof/decision.md",
      transitionNote: "parked",
    });
    const ports = makeQueuePorts(repo, { loadHumanRegistry: () => registry });
    const [alert] = await ports.listHumanAlerts({ minimumLevel: "NOTICE" });
    expect(alert).toBeDefined();

    const secrets = join(home, "slack.env");
    writeFileSync(secrets, "SLACK_BOT_TOKEN=xox" + "b-EXAMPLE-fake\n", { mode: 0o600 });
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-OWNER", secretsEnvFile: secrets }, home);
    let postCalls = 0;
    const transport = slackTransportFromFetch((url: string | URL) => {
      if (String(url).includes("conversations.history")) {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, messages: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }));
      }
      postCalls++;
      return Promise.resolve(new Response(JSON.stringify(postCalls === 1 ? { ok: true } : { ok: true, ts: "1724.9002" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
    });

    const firstWire = buildSlackGatewayWire({ clock: clockReading(() => new Date()), bufferFiles: nodeDispatchBufferFiles, stateFiles: nodeStateFs, humanFiles: nodeHumanRegistryFiles, credentialFiles: TMP_CREDENTIAL_FILES, env: {},
      home,
      queueRepo: repo,
      registry: { loadHumanRegistry: () => registry, resolveSlackHandle },
      outboundIntervalMs: 60_000,
      transport,
    });
    try {
      expect(firstWire.dispatcher.dispatch(OUTBOUND_OP, must(must(alert).destinationSession), alert)).toMatchObject({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(postCalls).toBe(1);
      expect(new DispatchBuffer(home, nodeDispatchBufferFiles).pending()).toHaveLength(1);
      expect(repo.listTransitions(row.qitemId).filter((transition) =>
        transition.transitionNote?.startsWith("slack-owner-notification-posted "),
      )).toEqual([]);
    } finally {
      firstWire.stop();
    }

    const replayWire = buildSlackGatewayWire({ clock: clockReading(() => new Date()), bufferFiles: nodeDispatchBufferFiles, stateFiles: nodeStateFs, humanFiles: nodeHumanRegistryFiles, credentialFiles: TMP_CREDENTIAL_FILES, env: {},
      home,
      queueRepo: repo,
      registry: { loadHumanRegistry: () => registry, resolveSlackHandle },
      outboundIntervalMs: 60_000,
      transport,
    });
    try {
      replayWire.startServices?.();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(postCalls).toBe(2);
      expect(new DispatchBuffer(home, nodeDispatchBufferFiles).pending()).toEqual([]);
      expect(repo.listTransitions(row.qitemId).filter((transition) =>
        transition.transitionNote?.startsWith("slack-owner-notification-posted "),
      )).toHaveLength(1);
    } finally {
      replayWire.stop();
    }
  });

  it("reconciles an already-landed root with its real Slack timestamp before routing the reply", async () => {
    const row = await repo.create({
      sourceSession: "dev-qa@v-openrig-build",
      destinationSession: "orch-lead@v-openrig-build",
      body: "await decision",
      nudge: false,
    });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "orch-lead@v-openrig-build",
      state: "blocked",
      blockedOn: "human-founder@kernel",
      summary: "Choose A or B",
      evidenceRef: "/proof/decision.md",
      transitionNote: "parked",
    });
    const ports = makeQueuePorts(repo, { loadHumanRegistry: () => registry });
    const [alert] = await ports.listHumanAlerts({ minimumLevel: "NOTICE" });
    expect(alert).toBeDefined();

    const secrets = join(home, "slack.env");
    writeFileSync(secrets, "SLACK_BOT_TOKEN=xox" + "b-EXAMPLE-fake\n", { mode: 0o600 });
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-OWNER", secretsEnvFile: secrets }, home);
    let postCalls = 0;
    let landedText = "";
    const transport = slackTransportFromFetch((url: string | URL, init?: RequestInit) => {
      if (String(url).includes("conversations.history")) {
        return Promise.resolve(new Response(JSON.stringify({
          ok: true,
          messages: [{ text: landedText, ts: "1724.9100" }],
        }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }));
      }
      postCalls++;
      landedText = ((JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { text?: string }).text ?? "");
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
    });

    const firstWire = buildSlackGatewayWire({ clock: clockReading(() => new Date()), bufferFiles: nodeDispatchBufferFiles, stateFiles: nodeStateFs, humanFiles: nodeHumanRegistryFiles, credentialFiles: TMP_CREDENTIAL_FILES, env: {},
      home,
      queueRepo: repo,
      registry: { loadHumanRegistry: () => registry, resolveSlackHandle },
      outboundIntervalMs: 60_000,
      transport,
    });
    try {
      expect(firstWire.dispatcher.dispatch(OUTBOUND_OP, must(must(alert).destinationSession), alert)).toMatchObject({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(postCalls).toBe(1);
      expect(new DispatchBuffer(home, nodeDispatchBufferFiles).pending()).toHaveLength(1);
    } finally {
      firstWire.stop();
    }

    const replayWire = buildSlackGatewayWire({ clock: clockReading(() => new Date()), bufferFiles: nodeDispatchBufferFiles, stateFiles: nodeStateFs, humanFiles: nodeHumanRegistryFiles, credentialFiles: TMP_CREDENTIAL_FILES, env: {},
      home,
      queueRepo: repo,
      registry: { loadHumanRegistry: () => registry, resolveSlackHandle },
      outboundIntervalMs: 60_000,
      transport,
    });
    try {
      replayWire.startServices?.();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(postCalls).toBe(1);
      expect(new DispatchBuffer(home, nodeDispatchBufferFiles).pending()).toEqual([]);

      const receipts = repo.listTransitions(row.qitemId).filter((transition) =>
        transition.transitionNote?.startsWith("slack-owner-notification-posted "),
      );
      expect(receipts).toHaveLength(1);
      expect(must(receipts[0]).transitionNote).toContain("message_ts=1724.9100");
      expect(must(receipts[0]).transitionNote).toContain("thread_ts=1724.9100");

      const resolveRoute = makeThreadRouteResolver({
        map: new ThreadSeatMap(new SqliteThreadSeatMappings(db), clockReading(() => new Date())),
        unroutedDestination: "operator-agent@kernel",
      });
      const reply: SlackEvent = {
        type: "message",
        user: "UFOUNDER",
        text: "Choose A",
        ts: "1724.9101",
        thread_ts: "1724.9100",
        channel: "C-OWNER",
      };
      expect(resolveRoute(reply)).toMatchObject({
        destination: "orch-lead@v-openrig-build",
        routeClass: "existing-thread",
        correlationQitemId: row.qitemId,
      });

      const contract = new MissionControlWriteContract({ clock: clockReading(() => new Date()), store: new SqliteMissionControlWriteStore({
        db,
        eventBus: bus,
        queueRepo: repo,
        actionLog: new MissionControlActionLog(new SqliteMissionControlActionStore(db)),
      }), queueRepo: repo });
      const router = new InboundRouter({
        queue: ports,
        seen: new SeenStore(join(home, "inbound-seen.jsonl"), nodeStateFs, clockReading(() => new Date())),
        deadLetter: new DeadLetterStore<SlackEvent>(join(home, "inbound-dead.jsonl"), nodeStateFs, clockReading(() => new Date())),
        destination: "operator-agent@kernel",
        resolveSender: () => ({ admitted: true, source: "human-founder@external" }),
        resolveRoute,
        resolveHumanReply: makeHumanReplyResolver(repo, contract),
      });
      expect(await router.route(reply)).toMatchObject({
        landed: true,
        correlationQitemId: row.qitemId,
        replyResolution: "resolved",
      });
      expect(repo.getById(row.qitemId)).toMatchObject({ state: "in-progress", blockedOn: null });
      expect(repo.listTransitions(row.qitemId).filter((transition) =>
        transition.ownerNotificationKind === "human-decision-resolved",
      )).toHaveLength(1);
      expect(await router.route(reply)).toMatchObject({ landed: false, disposition: "ignored", reason: "dup" });
      expect(repo.listTransitions(row.qitemId).filter((transition) =>
        transition.ownerNotificationKind === "human-decision-resolved",
      )).toHaveLength(1);
    } finally {
      replayWire.stop();
    }
  });

  it("resolves a direct human-owned request and wakes its originating seat exactly once", async () => {
    let nudges = 0;
    const directRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
      validateRig: () => true,
      loadHumanRegistry: () => registry,
      transport: {
        send() {
          nudges += 1;
          return Promise.resolve({ ok: true, verified: true });
        },
      },
    });
    const direct = await directRepo.create({
      sourceSession: "driver@rig",
      destinationSession: "human-founder@external",
      body: "Choose the release option.",
      summary: "Release choice",
      evidenceRef: "proof/release-choice.md",
      tier: "human-gate",
      nudge: false,
    });
    const map = new ThreadSeatMap(new SqliteThreadSeatMappings(db), clockReading(() => new Date()));
    map.open({
      threadTs: "T-DIRECT",
      channel: "C-OWNER",
      human: "human-founder@external",
      seat: "driver@rig",
      conversationId: direct.qitemId,
    });
    const resolver = makeHumanReplyResolver(directRepo, new MissionControlWriteContract({ clock: clockReading(() => new Date()), store: new SqliteMissionControlWriteStore({
      db,
      eventBus: bus,
      queueRepo: directRepo,
      actionLog: new MissionControlActionLog(new SqliteMissionControlActionStore(db)),
    }), queueRepo: directRepo }));
    const router = new InboundRouter({
      queue: makeQueuePorts(directRepo, { loadHumanRegistry: () => registry }),
      seen: new SeenStore(join(home, "direct-inbound-seen.jsonl"), nodeStateFs, clockReading(() => new Date())),
      deadLetter: new DeadLetterStore<SlackEvent>(join(home, "direct-inbound-dead.jsonl"), nodeStateFs, clockReading(() => new Date())),
      destination: "operator-agent@kernel",
      resolveSender: () => ({ admitted: true, source: "human-founder@external" }),
      resolveRoute: makeThreadRouteResolver({ map, unroutedDestination: "operator-agent@kernel" }),
      resolveHumanReply: resolver,
    });
    const reply: SlackEvent = {
      type: "message",
      user: "UFOUNDER",
      text: "Use option A.",
      ts: "200.2",
      thread_ts: "T-DIRECT",
      channel: "C-OWNER",
    };

    const beforeRows = directRepo.list({ limit: 100 }).length;
    expect(await router.route(reply)).toMatchObject({
      landed: true,
      correlationQitemId: direct.qitemId,
      replyResolution: "resolved",
    });
    const afterRows = directRepo.list({ limit: 100 }).length;
    expect(directRepo.getById(direct.qitemId)).toMatchObject({
      state: "done",
      closureReason: "no-follow-on",
    });
    const resolved = directRepo.listTransitions(direct.qitemId).filter((transition) =>
      transition.ownerNotificationKind === "human-decision-resolved",
    );
    expect(resolved).toHaveLength(1);
    expect(must(resolved[0]).transitionNote).not.toContain(must(reply.text));
    expect(afterRows - beforeRows).toBe(1);
    expect(nudges).toBe(1);

    expect(await router.route(reply)).toMatchObject({ landed: false, disposition: "ignored", reason: "dup" });
    expect(directRepo.list({ limit: 100 })).toHaveLength(afterRows);
    expect(directRepo.listTransitions(direct.qitemId).filter((transition) =>
      transition.ownerNotificationKind === "human-decision-resolved",
    )).toHaveLength(1);
    expect(nudges).toBe(1);

    const ordinary = await directRepo.create({
      sourceSession: "requester@rig",
      destinationSession: "driver@rig",
      body: "ordinary",
      nudge: false,
    });
    expect(await resolver({
      qitemId: ordinary.qitemId,
      actorSession: "human-founder@external",
      decision: "not this row",
    })).toBe("not-applicable");
    expect(directRepo.getById(ordinary.qitemId)?.state).toBe("pending");

    const mismatched = await directRepo.create({
      sourceSession: "driver@rig",
      destinationSession: "human-founder@external",
      body: "another choice",
      summary: "Another choice",
      evidenceRef: "proof/another-choice.md",
      tier: "human-gate",
      nudge: false,
    });
    expect(await resolver({
      qitemId: mismatched.qitemId,
      actorSession: "human-other@external",
      decision: "not this human",
    })).toBe("not-applicable");
    expect(directRepo.getById(mismatched.qitemId)?.state).toBe("pending");
  });
});
