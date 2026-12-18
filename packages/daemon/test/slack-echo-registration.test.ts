import { clockReading } from "./helpers/clock-reading.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { slackTransportFromFetch } from "../src/adapters/slack-http-transport.js";
import { nodeDispatchBufferFiles } from "../src/adapters/node-dispatch-buffer-files.js";
import { nodeStateFs } from "../src/adapters/node-slack-state-files.js";
import { nodeHumanRegistryFiles } from "../src/adapters/node-human-registry-files.js";
// Each post the gateway makes registers its Slack ts with the inbound liveness watch, so a healthy
// connection's echo of it counts. A multipart post's supplemental parts go into the primary's
// thread and reach the subsystem only through onPostedPart; they must register too, or a lost echo
// of one never counts as a miss.
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { buildSlackGatewayWire } from "./helpers/slack-gateway-files.js";
import { makeQueuePorts } from "../src/domain/gateway/slack/queue-access.js";
import { resolveSlackHandle } from "../src/domain/gateway/human-registry.js";
import { DEFAULT_CONFIG, saveConfig } from "../src/adapters/node-slack-config-files.js";
import type { WsLike } from "../src/domain/gateway/slack/socket-inbound.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { must } from "./helpers/must.js";

const registry = { ok: true as const, entities: [{ entityId: "human-founder", class: "human" as const, displayName: "Founder", address: "human-founder@external", connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle: "UFOUNDER" }], prefs: { deliveryClass: "A" as const } }] };
const request = { sourceSession: "author@rig", destinationSession: "human-founder@external", evidenceRef: "packages/daemon/test/slack-echo-registration.test.ts", summary: "Release ready", body: "The release is ready. No action needed.", nudge: false };
const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

describe("echo registration for every post", () => {
  let home: string;
  let db: ReturnType<typeof createDb>;
  let repo: ComposedQueueRepository;
  const stops: (() => void)[] = [];
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "slack-echo-reg-"));
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, loadHumanRegistry: () => registry });
  });
  afterEach(() => { for (const stop of stops.splice(0)) stop(); db.close(); rmSync(home, { recursive: true, force: true }); });

  it("registers a multipart post's supplemental part, so its echo alone confirms delivery", async () => {
    const item = await repo.create({ ...request, humanIntent: "update", humanDetail: "Known limit: synthetic delivery.", tags: ["escalation"] });
    const secrets = join(home, "fake.env");
    writeFileSync(secrets, "SLACK_BOT_TOKEN=xox" + "b-EXAMPLE-fake\nSLACK_APP_TOKEN=xapp-EXAMPLE-fake\n", { mode: 0o600 });
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-TEST", secretsEnvFile: secrets, minimumLevelThatInterrupts: "NOTICE" }, home);
    const sockets: WsLike[] = [];
    let posts = 0;
    const wire = buildSlackGatewayWire({ clock: clockReading(() => new Date()), bufferFiles: nodeDispatchBufferFiles, stateFiles: nodeStateFs, humanFiles: nodeHumanRegistryFiles, credentialFiles: TMP_CREDENTIAL_FILES, env: {},
      home, queueRepo: repo, registry: { loadHumanRegistry: () => registry, resolveSlackHandle },
      transport: slackTransportFromFetch((url) => {
        if (url.endsWith("apps.connections.open")) return Promise.resolve(reply({ ok: true, url: "wss://example.invalid/socket" }));
        if (url.endsWith("chat.postMessage")) { posts += 1; return Promise.resolve(reply({ ok: true, ts: `${String(posts)}.000001` })); }
        return Promise.resolve(reply({ ok: true, messages: [] }));
      }),
      wsFactory: () => {
        const ws: WsLike = { send: () => { return; }, close: () => { return; }, onopen: null, onmessage: null, onclose: null, onerror: null };
        sockets.push(ws);
        return ws;
      },
    });
    stops.push(() => { wire.stop(); });
    wire.startServices?.();
    await vi.waitFor(() => { expect(sockets).toHaveLength(1); });
    must(must(sockets[0]).onopen)();
    const inbound = () => Reflect.get(wire.status?.() ?? {}, "inbound") as { delivery?: string };
    expect(inbound().delivery).toBe("unknown");

    const [alert] = await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({});
    expect(wire.dispatcher.dispatch("post_message", request.destinationSession, alert)).toMatchObject({ ok: true });
    await vi.waitFor(() => { expect(repo.getById(item.qitemId)?.state).toBe("done"); });
    expect(posts, "a primary and one supplemental part").toBe(2);

    // Only the supplemental part (ts 2.000001, in the primary's thread) comes back.
    must(must(sockets[0]).onmessage)({ data: JSON.stringify({ envelope_id: "e-2", type: "events_api", payload: { event: { type: "message", bot_id: "B1", text: "ours", ts: "2.000001", thread_ts: "1.000001", channel: "C-TEST" } } }) });
    expect(inbound().delivery).toBe("delivering");
  });
});
