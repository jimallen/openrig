import { clockReading } from "./helpers/clock-reading.js";
import { slackTransportFromFetch } from "../src/adapters/slack-http-transport.js";
import { nodeHumanRegistryFiles } from "../src/adapters/node-human-registry-files.js";
// workspaces-ilu0, slice 5: Gateway resolves the bot token from the environment it is handed, never from the process.
// With Gateway inactive, the readiness reason distinguishes a resolved token from incomplete configuration without network I/O.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { healthHumanReadiness } from "../src/domain/health/health-context.js";
import { makeHumanReadinessQuery } from "../src/domain/gateway/human-readiness-query.js";
import { gatewayRoutes } from "../src/routes/gateway.js";
import { addHumanFragment } from "../src/domain/gateway/human-registry.js";
import { nodeSlackConfigFiles, DEFAULT_CONFIG, saveConfig } from "../src/adapters/node-slack-config-files.js";
import { credentialFilesFrom, NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { noSlackHttp } from "./helpers/no-slack-http.js";

const homes: string[] = [];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });

function homeWithHuman(): string {
  const home = mkdtempSync(join(tmpdir(), "health-human-readiness-env-"));
  homes.push(home);
  const added = addHumanFragment({ entityId: "alex", class: "human", displayName: "Alex", address: "alex@external",
    connectorBindings: [{ kind: "slack", connectorRef: "main", secretsRef: "env:pointer", role: "primary" }], prefs: { deliveryClass: "B" } }, home, nodeHumanRegistryFiles);
  expect(added.ok).toBe(true);
  saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-OWNER" }, home);
  return home;
}

// A fake token is built at run time so no credential-shaped literal sits in the source (scripts/test-credential-literals.test.mjs).
const fakeToken = (kind: string): string => ["xox", "b-EXAMPLE-"].join("") + kind;

describe("Health human readiness through Gateway's supplied environment", () => {
  it("does not query the connector for an unregistered human", async () => {
    const home = homeWithHuman();
    const read = vi.fn();
    expect(await healthHumanReadiness(nodeHumanRegistryFiles, home, "missing@external", true, { read })).toEqual({ ready: false, reason: "registered human primary connector unavailable" });
    expect(read).not.toHaveBeenCalled();
  });

  it("a token in the handed environment resolves; the answer moves on to the gateway state", async () => {
    const home = homeWithHuman();
    const r = await healthHumanReadiness(nodeHumanRegistryFiles, home, "alex@external", false, makeHumanReadinessQuery({ clock: clockReading(() => new Date()), home, credentialFiles: NO_CREDENTIAL_FILES, env: { SLACK_BOT_TOKEN: fakeToken("fake") }, slackTransport: noSlackHttp, configFiles: nodeSlackConfigFiles }));
    expect(r.reason).toBe("gateway subsystem is inactive");
  });

  it("reports readiness when configured and both connector checks succeed", async () => {
    const home = homeWithHuman();
    const token = fakeToken("ready");
    const query = makeHumanReadinessQuery({ clock: clockReading(() => new Date()), home, credentialFiles: NO_CREDENTIAL_FILES, env: { SLACK_BOT_TOKEN: token }, configFiles: nodeSlackConfigFiles,
      slackTransport: slackTransportFromFetch(() => Promise.resolve(new Response(JSON.stringify({ ok: true, channel: { is_member: true } }), { status: 200, headers: { "x-oauth-scopes": DEFAULT_CONFIG.requiredScopes.join(",") } }))) });
    const r = await healthHumanReadiness(nodeHumanRegistryFiles, home, "alex@external", true, query);
    expect(r).toEqual({ ready: true, reason: "required scopes and channel membership verified" });
    expect(JSON.stringify(r)).not.toContain(token);
  });

  it("a token only in the process environment is not seen", async () => {
    vi.stubEnv("SLACK_BOT_TOKEN", fakeToken("process"));
    const home = homeWithHuman();
    const r = await healthHumanReadiness(nodeHumanRegistryFiles, home, "alex@external", false, makeHumanReadinessQuery({ clock: clockReading(() => new Date()), home, credentialFiles: NO_CREDENTIAL_FILES, env: {}, slackTransport: noSlackHttp, configFiles: nodeSlackConfigFiles }));
    expect(r.reason).toBe("connector configuration is incomplete (bot token or channel missing)");
  });

  it("uses the supplied environment before the configured credential file", async () => {
    const home = homeWithHuman();
    const envToken = fakeToken("environment");
    const fileToken = fakeToken("file");
    const envFile = join(home, "test.env");
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-OWNER", secretsEnvFile: envFile }, home);
    const credentials = credentialFilesFrom({ [envFile]: `SLACK_BOT_TOKEN=${fileToken}\n` });
    const observed: string[] = [];
    const query = makeHumanReadinessQuery({ clock: clockReading(() => new Date()), home, credentialFiles: credentials, env: { SLACK_BOT_TOKEN: envToken }, configFiles: nodeSlackConfigFiles,
      slackTransport: slackTransportFromFetch((_url, init) => {
        observed.push(new Headers(init?.headers).get("authorization") ?? "");
        return Promise.resolve(new Response(JSON.stringify({ ok: true, channel: { is_member: true } }), { headers: { "x-oauth-scopes": DEFAULT_CONFIG.requiredScopes.join(",") } }));
      }) });
    const result = await healthHumanReadiness(nodeHumanRegistryFiles, home, "alex@external", true, query);
    expect(result.ready).toBe(true);
    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every((value) => value === `Bearer ${envToken}`)).toBe(true);
    expect(JSON.stringify(result)).not.toContain(envToken);

    observed.length = 0;
    const fileOnly = makeHumanReadinessQuery({ clock: clockReading(() => new Date()), home, credentialFiles: credentials, env: {}, configFiles: nodeSlackConfigFiles,
      slackTransport: slackTransportFromFetch((_url, init) => {
        observed.push(new Headers(init?.headers).get("authorization") ?? "");
        return Promise.resolve(new Response(JSON.stringify({ ok: true, channel: { is_member: true } }), { headers: { "x-oauth-scopes": DEFAULT_CONFIG.requiredScopes.join(",") } }));
      }) });
    expect((await healthHumanReadiness(nodeHumanRegistryFiles, home, "alex@external", true, fileOnly)).ready).toBe(true);
    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every((value) => value === `Bearer ${fileToken}`)).toBe(true);
  });

  it("reports unreadable connector configuration as incomplete", async () => {
    const home = homeWithHuman();
    const files = { ...nodeSlackConfigFiles, readOwnConfig: () => ({ ok: false as const, problem: "missing" as const, message: "unreadable" }) };
    const r = await healthHumanReadiness(nodeHumanRegistryFiles, home, "alex@external", false, makeHumanReadinessQuery({ clock: clockReading(() => new Date()), home, credentialFiles: NO_CREDENTIAL_FILES, env: { SLACK_BOT_TOKEN: fakeToken("fake") }, slackTransport: noSlackHttp, configFiles: files }));
    expect(r).toEqual({ ready: false, reason: "connector configuration is incomplete (bot token or channel missing)" });
  });

  it("does not return a token echoed by a failed connector probe", async () => {
    const home = homeWithHuman();
    const token = fakeToken("echoed");
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
    const r = await healthHumanReadiness(nodeHumanRegistryFiles, home, "alex@external", true, makeHumanReadinessQuery({ clock: clockReading(() => new Date()), home, credentialFiles: NO_CREDENTIAL_FILES, env: { SLACK_BOT_TOKEN: token },
      slackTransport: slackTransportFromFetch(() => Promise.reject(new Error(`probe failed: ${token}`))), configFiles: nodeSlackConfigFiles }));
    expect(r.ready).toBe(false);
    expect(JSON.stringify(r)).not.toContain(token);
    expect(JSON.stringify(logs.flatMap((log) => log.mock.calls))).not.toContain(token);
    for (const log of logs) log.mockRestore();
  });

  it("redacts a token echoed by the channel membership check", async () => {
    const home = homeWithHuman();
    const token = fakeToken("membership");
    const query = makeHumanReadinessQuery({ clock: clockReading(() => new Date()), home, credentialFiles: NO_CREDENTIAL_FILES, env: { SLACK_BOT_TOKEN: token }, configFiles: nodeSlackConfigFiles,
      slackTransport: slackTransportFromFetch((url) => url.endsWith("/auth.test")
        ? Promise.resolve(new Response(JSON.stringify({ ok: true }), { headers: { "x-oauth-scopes": DEFAULT_CONFIG.requiredScopes.join(",") } }))
        : Promise.reject(new Error(`membership failed: ${token}`))) });
    const result = await healthHumanReadiness(nodeHumanRegistryFiles, home, "alex@external", true, query);
    expect(result.ready).toBe(false);
    expect(result.reason).toContain("channel membership verification unavailable");
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it("does not leak a token if connector configuration loading throws", async () => {
    const home = homeWithHuman();
    const token = fakeToken("config-error");
    const files = { ...nodeSlackConfigFiles, readOwnConfig: () => { throw new Error(`cannot load ${token}`); } };
    const query = makeHumanReadinessQuery({ clock: clockReading(() => new Date()), home, credentialFiles: NO_CREDENTIAL_FILES, env: { SLACK_BOT_TOKEN: token }, configFiles: files, slackTransport: noSlackHttp });
    let caught: unknown;
    try { await healthHumanReadiness(nodeHumanRegistryFiles, home, "alex@external", true, query); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(Error);
    expect(String(caught)).not.toContain(token);
    expect(String(caught)).toContain("human delivery readiness unavailable");
  });

  it("does not leak a token if the credential reader throws", async () => {
    const home = homeWithHuman();
    const token = fakeToken("credential-error");
    const envFile = join(home, "test.env");
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-OWNER", secretsEnvFile: envFile }, home);
    const credentials = { ...NO_CREDENTIAL_FILES, read: () => { throw new Error(`cannot read ${token}`); } };
    const query = makeHumanReadinessQuery({ clock: clockReading(() => new Date()), home, credentialFiles: credentials, env: {}, configFiles: nodeSlackConfigFiles, slackTransport: noSlackHttp });
    let caught: unknown;
    try { await healthHumanReadiness(nodeHumanRegistryFiles, home, "alex@external", true, query); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(Error);
    expect(String(caught)).not.toContain(token);
    expect(String(caught)).toContain("human delivery readiness unavailable");
  });

  it("routes the same Gateway read through the real human lookup without exposing an echoed token", async () => {
    const home = homeWithHuman();
    const token = fakeToken("route");
    const query = makeHumanReadinessQuery({ clock: clockReading(() => new Date()), home, credentialFiles: NO_CREDENTIAL_FILES, env: { SLACK_BOT_TOKEN: token },
      slackTransport: slackTransportFromFetch(() => Promise.reject(new Error(`probe failed: ${token}`))), configFiles: nodeSlackConfigFiles });
    const app: Hono<{ Variables: { gatewaySubsystem: { status: () => { state: string } } } }> = new Hono();
    app.use("*", async (c, next) => { c.set("gatewaySubsystem", { status: () => ({ state: "active" }) }); await next(); });
    app.route("/", gatewayRoutes({ home, humanReadinessQuery: query }));
    const response = await app.request("/human/alex/readiness");
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(body).toMatchObject({ ok: true, readiness: { state: "indeterminate", ready: false } });
    expect(JSON.stringify(body)).not.toContain(token);
  });
});
