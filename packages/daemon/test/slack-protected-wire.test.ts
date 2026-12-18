import { clockReading } from "./helpers/clock-reading.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { slackTransportFromFetch } from "../src/adapters/slack-http-transport.js";
// Real queue and Slack wire, with private canaries and a fake Slack transport.
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { nodeDispatchBufferFiles } from "../src/adapters/node-dispatch-buffer-files.js";
import { nodeHumanRegistryFiles } from "../src/adapters/node-human-registry-files.js";
import { nodeStateFs } from "../src/adapters/node-slack-state-files.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { makeQueuePorts } from "../src/domain/gateway/slack/queue-access.js";
import { buildSlackGatewayWire } from "./helpers/slack-gateway-files.js";
import { DEFAULT_CONFIG, saveConfig } from "../src/adapters/node-slack-config-files.js";
import { resolveSlackHandle } from "../src/domain/gateway/human-registry.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { TERMINAL_TOKEN_FILE } from "../src/domain/instance-credential-paths.js";
import { CODEX_SEATS_FOLDER } from "../src/domain/instance-credential-paths.js";
import { instanceCredentialPaths } from "../src/domain/instance-credential-paths.js";
import { defaultReadLocalImage } from "../src/adapters/node-slack-local-attachment.js";
import { must } from "./helpers/must.js";

const human = "human-founder@external";
const registry = { ok: true as const, entities: [{ entityId: "human-founder", class: "human" as const, displayName: "Founder", address: human, connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle: "UFOUNDER" }], prefs: { deliveryClass: "A" as const } }] };
const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

describe("VSTAGR outbound attachment through a link to a protected file", () => {
  let home: string;
  let db: ReturnType<typeof createDb>;
  let repo: ComposedQueueRepository;
  let wire: ReturnType<typeof buildSlackGatewayWire> | undefined;
  let uploaded: Buffer | null;
  let completes: number;
  let posts: number;
  let logs: string[];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "vs-tagr-"));
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, loadHumanRegistry: () => registry });
    uploaded = null; completes = 0; posts = 0; logs = [];
    const secrets = join(home, "fake.env");
    writeFileSync(secrets, "SLACK_BOT_TOKEN=fixture-token\n", { mode: 0o600 });
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C0DEFAULT", secretsEnvFile: secrets }, home);
    wire = buildSlackGatewayWire({ clock: clockReading(() => new Date()), bufferFiles: nodeDispatchBufferFiles, humanFiles: nodeHumanRegistryFiles, stateFiles: nodeStateFs, credentialFiles: TMP_CREDENTIAL_FILES, env: {}, home, queueRepo: repo,
      readLocalImage: (ref) => defaultReadLocalImage(ref, instanceCredentialPaths(home, { legacyRiggedHome: join(home, "legacy"), dbPath: null, transcriptsRoots: [] })),
      log: (message) => logs.push(message),
      registry: { loadHumanRegistry: () => registry, resolveSlackHandle },
      transport: slackTransportFromFetch(async (url, init) => {
        if (url.endsWith("files.getUploadURLExternal")) return reply({ ok: true, upload_url: "https://files.slack.invalid/put/x", file_id: "F-X" });
        if (url === "https://files.slack.invalid/put/x") { uploaded = Buffer.from(await new Response(init?.body).arrayBuffer()); return new Response("ok"); }
        if (url.endsWith("files.completeUploadExternal")) { completes++; return reply({ ok: true }); }
        posts++; return reply({ ok: true, ts: "123.456" });
      }),
    });
    wire.startServices?.();
  });
  afterEach(() => { wire?.stop(); db.close(); rmSync(home, { recursive: true, force: true }); });

  async function send(evidenceRef: string, upload: boolean): Promise<Buffer | null> {
    const item = await repo.create({ sourceSession: "impl@my-rig", destinationSession: human, summary: "proof", body: "see attachment", nudge: false, evidenceRef });
    const alert = (await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({})).find((q) => q.qitemId === item.qitemId);
    expect(alert).toBeDefined();
    expect(must(wire).dispatcher.dispatch("post_message", human, alert)).toMatchObject({ ok: true });
    await vi.waitFor(() => { expect(logs.some((message) => message.includes(`delivered `) && message.includes(item.qitemId))).toBe(true); });
    expect(posts).toBe(1);
    if (upload) await vi.waitFor(() => { expect(completes).toBe(1); });
    return uploaded;
  }
  const canary = () => Buffer.from(`CANARY-${randomBytes(16).toString("hex")}\n`);

  it("control: a plain image is uploaded", async () => {
    const img = join(home, "shot.png"); const bytes = randomBytes(64); writeFileSync(img, bytes);
    const got = await send(img, true);
    expect(got?.equals(bytes)).toBe(true);
  });

  it("the terminal token, named through a symlink ending .png", async () => {
    const token = join(home, TERMINAL_TOKEN_FILE); const bytes = canary(); writeFileSync(token, bytes, { mode: 0o600 });
    const link = join(home, "evidence", "proof.png"); mkdirSync(join(home, "evidence")); symlinkSync(token, link);
    const got = await send(link, false);
    expect(got).toBeNull();
    expect(completes).toBe(0);
  });

  it("the terminal token, named through a hard link ending .png (O_NOFOLLOW would not stop this)", async () => {
    const token = join(home, TERMINAL_TOKEN_FILE); const bytes = canary(); writeFileSync(token, bytes, { mode: 0o600 });
    const link = join(home, "proof-hard.png"); linkSync(token, link);
    const got = await send(link, false);
    expect(got).toBeNull();
    expect(completes).toBe(0);
  });

  it("a Codex seat login (codex-seats/<seat>/auth.json), named through a symlink ending .pdf", async () => {
    const dir = join(home, CODEX_SEATS_FOLDER, "impl"); mkdirSync(dir, { recursive: true });
    const login = join(dir, "auth.json"); const bytes = canary(); writeFileSync(login, bytes, { mode: 0o600 });
    const link = join(home, "evidence-login.pdf"); symlinkSync(login, link);
    const got = await send(link, false);
    expect(got).toBeNull();
    expect(completes).toBe(0);
  });
});
