import { nodeHumanRegistryFiles } from "../src/adapters/node-human-registry-files.js";
import { nodeConnectionAuditLog } from "../src/adapters/node-connection-audit-log.js";
import { nodeCredentialFileReader } from "../src/adapters/node-credential-file-reader.js";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stringify } from "yaml";
import { SettingsStore, SETTINGS_VALID_KEYS } from "../src/domain/user-settings/settings-store.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { settingsBrowser } from "../src/domain/user-settings/settings-browser.js";
import { readNodeSettingsSourceFile } from "../src/adapters/node-settings-source-file.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { configRoutes } from "../src/routes/config.js";
import { nodeSlackConfigFiles, DEFAULT_CONFIG, configPathFor, saveConfig } from "../src/adapters/node-slack-config-files.js";
import { addHumanFragment, projectionPath } from "../src/domain/gateway/human-registry.js";
import { DEFAULT_HEALTH_POLICY } from "../src/domain/health/health-policy.js";
import { channelStateDigest } from "../src/domain/gateway/channel-operations.js";
import { must } from "./helpers/must.js";

let home: string, store: SettingsStore;
const credential = "fixture-private-bot-value";
let external: ReturnType<typeof vi.fn>;
const read = () => settingsBrowser(nodeConnectionAuditLog, nodeHumanRegistryFiles, nodeCredentialFileReader, nodeSlackConfigFiles, process.env, store, null, home, readNodeSettingsSourceFile, systemClock, { pid: 1, now: () => Date.parse("2001-02-03T00:00:00.000Z") });
const entry = (key: string) => must(read().entries.find((e) => e.key === key));
function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(readdirSync(dir, { withFileTypes: true }).flatMap((d): [string, string][] => {
    const file = join(dir, d.name);
    return d.isDirectory() ? Object.entries(snapshot(file)) : [[file, readFileSync(file).toString("base64")]];
  }));
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "s06-browser-"));
  store = openSettingsStore(join(home, "config.json"));
  for (const key of Object.keys(process.env).filter((k) => /^(OPENRIG_|RIGGED_|SLACK_)/.test(k))) vi.stubEnv(key, "");
  vi.stubEnv("OPENRIG_HOME", home);
  vi.stubEnv("OPENRIG_WORKSPACE_ROOT", join(home, "workspace"));
  external = vi.fn(() => { throw new Error("Unexpected external call"); });
  vi.stubGlobal("fetch", external);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); rmSync(home, { recursive: true, force: true }); });

describe("passive CONFIG read view", () => {
  it("enumerates actual registry and dynamic entries, while missing structured sources stay distinct", () => {
    const first = read();
    expect(first.entries.filter((e) => e.group === "general").map((e) => e.key)).toEqual([...SETTINGS_VALID_KEYS]);
    expect(first.sources.map((s) => [s.id, s.state])).toEqual([
      ["general", "missing"], ["slack", "missing"], ["people", "missing"], ["hosts", "missing"], ["health", "missing"],
    ]);
    expect(entry("slack.enabled")).toMatchObject({ value: false, source: "default" });
    store.set("feed.subscriptions.fixture-host.enabled", "true");
    expect(entry("feed.subscriptions.fixture-host.enabled")).toMatchObject({ value: true, defaultValue: false, source: "file" });
    expect(entry("retention.usage_samples_days")).toMatchObject({ value: 14, source: "default" });
    expect(entry("ui.terminal.max_live_terminals")).toMatchObject({ value: "", scope: "Legacy web client" });
    // The preparation's CLI/daemon parity failure is retained, not "fixed" here.
    expect(entry("workflow.exception_routing")).toMatchObject({ value: "", defaultValue: "", source: "default" });
  });

  it("uses resolver provenance and keeps full safe values; unexpected values and instruction bodies stay withheld", () => {
    const longPath = join(home, "one very long folder", "detail".repeat(50));
    writeFileSync(store.configPath, JSON.stringify({ workspace: { projectsRoot: longPath },
      host: { name: { innocent: credential } }, policies: { claudeCompaction: { messageInline: credential } } }));
    vi.stubEnv("OPENRIG_UI_TIMEZONE", "Europe/London");
    expect(entry("workspace.projects_root")).toMatchObject({ value: longPath, source: "file", visibility: "shown" });
    expect(entry("ui.timezone")).toMatchObject({ value: "Europe/London", source: "env" });
    expect(entry("host.name")).toMatchObject({ value: null, source: "file", visibility: "withheld" });
    expect(entry("policies.claude_compaction.message_inline")).toMatchObject({ value: null, visibility: "withheld" });
    expect(JSON.stringify(read())).not.toContain(credential);
  });

  it.each(["{ broken", "null", "[]"])("keeps malformed general source %s separate from readable health and Slack", (bytes) => {
    writeFileSync(store.configPath, bytes);
    const result = read();
    expect(result.sources.find((s) => s.id === "general")?.state).toBe("malformed");
    expect(result.entries.filter((e) => e.group === "general").every((e) => e.visibility === "unavailable")).toBe(true);
    expect(result.entries.filter((e) => e.group === "general").every((e) => !e.defaultKnown)).toBe(true);
    expect(result.entries.find((e) => e.key === "health.policy.diagnosis.enabled")?.value).toBe(false);
    expect(result.entries.find((e) => e.key === "slack.enabled")?.value).toBe(false);
  });

  it("keeps a removed configuration unavailable without claiming fallback defaults", () => {
    writeFileSync(store.configPath, JSON.stringify({ context: { packsRoot: "/obsolete" } }));
    expect(read().sources.find((s) => s.id === "general")?.state).toBe("unavailable");
    expect(entry("workspace.root").visibility).toBe("unavailable");
  });

  it.each(["malformed", "unavailable", "disabled"])("keeps %s Slack from hiding general settings", (state) => {
    if (state === "malformed") writeFileSync(configPathFor(home), "{ " + credential);
    if (state === "unavailable") mkdirSync(configPathFor(home));
    if (state === "disabled") saveConfig({ ...DEFAULT_CONFIG, enabled: false }, home);
    const result = read();
    expect(result.sources.find((s) => s.id === "slack")?.state).toBe(state === "disabled" ? "available" : state);
    expect(entry("queue.wake_retry_cap").value).toBe(3);
    expect(entry("slack.enabled")).toMatchObject(state === "disabled"
      ? { value: false, source: "file", visibility: "shown" } : { value: null, visibility: "unavailable" });
    expect(JSON.stringify(result)).not.toContain(credential);
  });

  it("the route without an injected home reports the process's OpenRig home, as the injected one does", async () => {
    const browse = async (opts: { home?: string }): Promise<{ home: string }> => {
      const http: Hono<{ Variables: { settingsStore: typeof store } }> = new Hono();
      http.use("*", async (c, next) => { c.set("settingsStore", store); await next(); });
      http.route("/api/config", configRoutes(opts));
      return await (await http.request("/api/config?view=browser")).json() as { home: string };
    };
    vi.stubEnv("OPENRIG_HOME", home);
    try {
      const injected = await browse({ home });
      expect((await browse({})).home).toBe(injected.home);
    } finally { vi.unstubAllEnvs(); }
  });

  it("covers structured owners safely and does not repair, write or contact a target during repeated route reads", async () => {
    const envFile = join(home, "credentials.env");
    writeFileSync(envFile, "SLACK_BOT_TOKEN=" + credential + "\n", { mode: 0o600 });
    saveConfig({ ...DEFAULT_CONFIG, sourceLabel: credential, secretsEnvFile: envFile }, home);
    store.set("workspace.projects_root", join(home, credential));
    expect(addHumanFragment({ entityId: "alex", class: "human", displayName: "Alex", address: "alex@external",
      prefs: { deliveryClass: "B", availability: "focus" },
      connectorBindings: [{ kind: "slack", connectorRef: "main", secretsRef: "vault://private-fixture", role: "primary", handle: "U-FIXTURE" }],
    }, home, nodeHumanRegistryFiles).ok).toBe(true);
    writeFileSync(join(home, "hosts.yaml"), stringify({ hosts: [{ id: "remote", transport: "http",
      url: "https://user:unpublished-value@example.test/private-path?q=private-query#private-fragment",
      bearer_file: "/private-auth-reference", notes: "private free notes" }] }));
    mkdirSync(join(home, "health"));
    writeFileSync(join(home, "health", "policy.json"), JSON.stringify(DEFAULT_HEALTH_POLICY));
    const before = snapshot(home);
    const http: Hono<{ Variables: { settingsStore: typeof store } }> = new Hono();
    http.use("*", async (c, next) => { c.set("settingsStore", store); await next(); });
    http.route("/api/config", configRoutes({ home }));
    for (let i = 0; i < 2; i++) {
      const response = await http.request("/api/config?view=browser");
      expect(response.status).toBe(200);
      const result = (await response.json()) as { entries: { key: string; value?: unknown; visibility?: string }[] };
      const bytes = JSON.stringify(result);
      for (const hidden of [credential, "private-fixture", "private-auth-reference", "private free notes",
        "unpublished-value", "private-path", "private-query", "private-fragment"]) expect(bytes.includes(hidden)).toBe(false);
      expect(result.entries.find((e: { key: string }) => e.key.startsWith("hosts.") && e.key.endsWith(".url"))).toMatchObject({ value: "https://example.test" });
      expect(result.entries.find((e: { key: string }) => e.key.startsWith("people.") && e.key.endsWith(".credentialReference"))).toMatchObject({ value: true });
      expect(result.entries.find((e: { key: string }) => e.key === "workspace.projects_root")).toMatchObject({ visibility: "withheld" });
      expect(result.entries.some((e: { key: string }) => e.key === "health.policy.thresholds.ceremonyTransitions")).toBe(true);
    }
    expect(snapshot(home)).toEqual(before);
    expect(external).not.toHaveBeenCalled();
    // Existing route contract remains a general settings map, not the browser payload.
    expect(await (await http.request("/api/config")).json()).toHaveProperty(["settings", "workspace.projects_root"]);
  });

  it("masks environment credentials even when Slack cannot load", () => {
    vi.stubEnv("SLACK_BOT_TOKEN", credential);
    writeFileSync(configPathFor(home), "malformed");
    store.set("host.name", credential);
    expect(JSON.stringify(read()).includes(credential)).toBe(false);
    expect(entry("host.name").visibility).toBe("withheld");
  });

  it("retains target selection keys when registry order changes", () => {
    const a = { id: "first", transport: "ssh", target: "first.example" };
    const b = { id: "second", transport: "ssh", target: "second.example" };
    const file = join(home, "hosts.yaml");
    writeFileSync(file, stringify({ hosts: [a, b] }));
    const key = must(read().entries.find((e) => e.group === "hosts" && e.value === "first.example")).key;
    writeFileSync(file, stringify({ hosts: [b, a] }));
    expect(read().entries.find((e) => e.key === key)?.value).toBe("first.example");
  });

  it("shows a hosts.yaml the credential rule refuses as unavailable, not malformed (o9o.151)", () => {
    const file = join(home, "hosts.yaml");
    writeFileSync(file, stringify({ hosts: [{ id: "first", transport: "ssh", target: "first.example" }] }));
    chmodSync(file, 0o664); // the group can change it: refused, never read
    const result = read();
    expect(result.sources.find((s) => s.id === "hosts")?.state).toBe("unavailable");
    expect(result.entries.some((e) => e.group === "hosts")).toBe(false);
  });

  it("isolates malformed host, health and human sources and refreshes away old values", () => {
    writeFileSync(join(home, "hosts.yaml"), "hosts: invalid");
    mkdirSync(join(home, "health"));
    writeFileSync(join(home, "health", "policy.json"), "{ " + credential);
    mkdirSync(join(home, "gateway"), { recursive: true });
    writeFileSync(projectionPath(home), credential);
    const result = read();
    for (const id of ["hosts", "health", "people"]) expect(result.sources.find((s) => s.id === id)?.state).toBe("malformed");
    expect(result.entries.find((e) => e.key === "health.policy.diagnosis.enabled")?.visibility).toBe("unavailable");
    expect(result.entries.find((e) => e.key === "workspace.root")?.visibility).toBe("shown");
    expect(JSON.stringify(result)).not.toContain(credential);
  });

  it("separates configured enablement from matching/changed and missing running observations", () => {
    const cfg = { ...DEFAULT_CONFIG, enabled: false };
    saveConfig(cfg, home);
    const matching = settingsBrowser(nodeConnectionAuditLog, nodeHumanRegistryFiles, nodeCredentialFileReader, nodeSlackConfigFiles, process.env, store, { state: "active", connector: { configurationDigest: channelStateDigest(cfg) } }, home, readNodeSettingsSourceFile, systemClock, { pid: 1, now: () => Date.parse("2001-02-03T00:00:00.000Z") });
    expect(matching.sources.find((s) => s.id === "slack")?.detail).toContain("Disabled; applied matching");
    const changed = settingsBrowser(nodeConnectionAuditLog, nodeHumanRegistryFiles, nodeCredentialFileReader, nodeSlackConfigFiles, process.env, store, { state: "active", connector: { configurationDigest: "old" } }, home, readNodeSettingsSourceFile, systemClock, { pid: 1, now: () => Date.parse("2001-02-03T00:00:00.000Z") });
    expect(changed.sources.find((s) => s.id === "slack")?.detail).toContain("applied changed");
    expect(read().sources.find((s) => s.id === "slack")?.detail).toContain("applied unverified");
  });
});

describe("#192 channel map in the CONFIG read view", () => {
  it("is a default empty entry without a map, and one safe line per entry from the file", () => {
    saveConfig({ ...DEFAULT_CONFIG, channel: "C0DEFAULT" }, home);
    expect(entry("slack.channelMap")).toMatchObject({ value: "", defaultValue: "", source: "default", visibility: "shown" });
    saveConfig({ ...DEFAULT_CONFIG, channel: "C0DEFAULT", channelMap: [
      { match: "my-rig", channel: "C0EXAMPLE1" }, { match: "pr@my-rig", channel: "C0EXAMPLE2" },
    ] }, home);
    expect(entry("slack.channelMap")).toMatchObject({ value: "my-rig: C0EXAMPLE1, pr@my-rig: C0EXAMPLE2", source: "file", visibility: "shown" });
  });
});
