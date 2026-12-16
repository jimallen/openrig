// workspaces-un1t: `rig config` resolves a key's default and judges a written value exactly as the daemon's settings store does, for EVERY key. The CLI takes both
// from the daemon (`@openrig/daemon/settings-validation`) and keeps no per-key table of its own; this census compares the two stores key by key.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import ts from "typescript";
import { ConfigStore, deriveWorkspaceDefault } from "../src/config-store.js";
import { settingsDefaultValue, WORKSPACE_DERIVED_SETTING_KEYS } from "@openrig/daemon/settings-validation";
import { NOOP_DIAGNOSTIC_SINK } from "../../daemon/src/domain/diagnostic-sink.js";
import { SettingsStore } from "../../daemon/src/domain/user-settings/settings-store.js";
import type { SettingsFile } from "../../daemon/src/domain/user-settings/settings-file.js";
import { KEY_TO_PATH, SETTINGS_VALID_KEYS } from "../../daemon/src/domain/user-settings/settings-store.js";

const INPUTS = ["", "0", "-1", "1", "1.5", "80", "99", "100", "101", "abc", "80abc", "true", "false", "always", "never", "local", "x y", "/abs/path", "relative/path"];

function memoryFile(): SettingsFile {
  let content: string | null = null;
  return {
    path: "/mem/.openrig/config.json",
    read: () => (content === null ? { ok: false, problem: "missing", message: "no config.json" } : { ok: true, content }),
    exists: () => content !== null,
    write: (c: string) => { content = c; },
    remove: () => { content = null; },
  };
}

describe("rig config and the daemon's settings store agree on every key (workspaces-un1t)", () => {
  let dir: string;
  let cli: ConfigStore;
  let daemon: SettingsStore;

  beforeEach(() => {
    for (const k of Object.keys(process.env)) if (k.startsWith("OPENRIG_") || k.startsWith("RIGGED_")) vi.stubEnv(k, undefined);
    dir = mkdtempSync(join(tmpdir(), "cfg-values-"));
    vi.stubEnv("OPENRIG_HOME", dir);
    cli = new ConfigStore(join(dir, "config.json"));
    // the CLI reads its home once at load (db.path's default sits directly in it); the daemon store is given that same home, so the path defaults are comparable
    daemon = new SettingsStore(memoryFile(), dirname(String(cli.resolveWithSource("db.path").defaultValue)), {}, NOOP_DIAGNOSTIC_SINK, () => "UTC");
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

  it.each([
    { action: "set", key: "health.context_pressure.warning_percent", warning: 95, critical: [], malformed: "critical" },
    { action: "set", key: "health.context_pressure.critical_percent", warning: [100], critical: 99, malformed: "warning" },
    { action: "reset", key: "health.context_pressure.warning_percent", warning: 95, critical: [], malformed: "critical" },
    { action: "reset", key: "health.context_pressure.critical_percent", warning: [100], critical: 99, malformed: "warning" },
  ] as const)("reports malformed $malformed in CLI $action without writing", ({ action, key, warning, critical, malformed }) => {
    const path = join(dir, "config.json");
    const before = JSON.stringify({ health: { contextPressure: { warningPercent: warning, criticalPercent: critical } } });
    writeFileSync(path, before);
    expect(() => { if (action === "set") cli.set(key, "50"); else cli.reset(key); }).toThrow(`Invalid context-pressure policy: ${malformed} is not a number`);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("keeps exactly one byte-identical context-pressure formatter in each store", () => {
    const paths = [new URL("../src/config-store.ts", import.meta.url), new URL("../../daemon/src/domain/user-settings/settings-store.ts", import.meta.url)];
    const bodies = paths.map((path) => {
      const source = ts.createSourceFile(path.pathname, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
      const matches = source.statements.filter((node) => ts.isFunctionDeclaration(node) && node.name?.text === "contextPressureConflict");
      expect(matches).toHaveLength(1);
      return matches.map((node) => node.getText(source));
    });
    expect(bodies[0]).toEqual(bodies[1]);
  });

  it("keeps numeric context-pressure refusal text identical in both stores", () => {
    cli.set("health.context_pressure.critical_percent", "100");
    cli.set("health.context_pressure.warning_percent", "99");
    daemon.set("health.context_pressure.critical_percent", "100");
    daemon.set("health.context_pressure.warning_percent", "99");
    const expected = "Invalid context-pressure policy: warning (99) must be less than critical (97)";
    expect(() => { cli.set("health.context_pressure.critical_percent", "97"); }).toThrow(expected);
    expect(() => { daemon.set("health.context_pressure.critical_percent", "97"); }).toThrow(expected);
  });

  it("the resolved default of every key is the same value in both stores", () => {
    expect(SETTINGS_VALID_KEYS.length).toBeGreaterThan(80);
    const diffs: string[] = [];
    for (const key of SETTINGS_VALID_KEYS) {
      if (key === "ui.timezone") continue; // host-dependent: the CLI reads the process zone, the daemon is handed one (compared in the next row)
      const a = cli.resolveWithSource(key).defaultValue;
      const b = daemon.resolveOne(key).defaultValue;
      if (a !== b) diffs.push(`${key}: cli=${JSON.stringify(a)} daemon=${JSON.stringify(b)}`);
    }
    expect(diffs).toEqual([]);
  });

  it("N2: workflow.exception_routing resolves \"\" in the CLI as in the daemon (it was undefined)", () => {
    expect(cli.resolveWithSource("workflow.exception_routing").defaultValue).toBe("");
    expect(cli.get("workflow.exception_routing")).toBe("");
  });

  it("an unset ui.timezone is the host's zone in the CLI, as the daemon resolves it when handed that zone", () => {
    vi.stubEnv("TZ", "Asia/Tokyo");
    const zone = String(cli.resolveWithSource("ui.timezone").defaultValue);
    expect(zone).toBe(new Intl.DateTimeFormat().resolvedOptions().timeZone);
    const handed = new SettingsStore(memoryFile(), dir, {}, NOOP_DIAGNOSTIC_SINK, () => zone);
    expect(handed.resolveOne("ui.timezone").defaultValue).toBe(zone);
  });

  it("config-store.ts keeps no default table: no DEFAULTS object, defaults come from the daemon surface", () => {
    const src = readFileSync(new URL("../src/config-store.ts", import.meta.url), "utf8");
    expect(src).toContain('from "@openrig/daemon/settings-validation"');
    expect(src).not.toMatch(/const DEFAULTS\b/);
    expect(src).not.toMatch(/DEFAULT_CLAUDE_COMPACTION_/);
    expect(src).not.toMatch(/KEY_CONSTRAINTS|IntegerConstraint|percentageConstraint|wakeHumanRungConstraint|function coerceValue/); // no per-key validator of its own
    expect(src).toContain("coerceAndValidateSetting(");
    expect(src).toContain("validateTypedSettingFileValue(");
  });

  it("deriveWorkspaceDefault answers a default only for the workspace-derived keys and \"\" for every other key (verify-screen N1)", () => {
    const derived: string[] = [];
    const others: string[] = [];
    for (const key of SETTINGS_VALID_KEYS) {
      if (key.startsWith("feed.subscriptions.")) continue;
      if (WORKSPACE_DERIVED_SETTING_KEYS.has(key)) { derived.push(key); expect(deriveWorkspaceDefault(key, "/ws"), key).toBe(String(settingsDefaultValue(key, "/ws", dirname(String(cli.resolveWithSource("db.path").defaultValue))))); }
      else { others.push(key); expect(deriveWorkspaceDefault(key, "/ws"), key).toBe(""); }
    }
    expect(derived.length, "control: the workspace-derived keys judged (7 in the daemon set at this base)").toBeGreaterThanOrEqual(7);
    expect(others.length, "control: the other keys judged").toBeGreaterThan(60);
    expect(deriveWorkspaceDefault("daemon.port", "/ws")).toBe("");
    expect(deriveWorkspaceDefault("ui.timezone", "/ws")).toBe("");
    expect(deriveWorkspaceDefault("workspace.specs_root", "/ws")).toBe("/ws/specs");
  });

  it("a value already in config.json is judged the same way by both stores: resolved with its source, or the same refusal", () => {
    const FILE_VALUES: unknown[] = [0, -1, 1.5, 80, 101, "abc", "", true, "always"];
    const diffs: string[] = [];
    let judged = 0;
    for (const key of SETTINGS_VALID_KEYS) {
      if (key.startsWith("feed.subscriptions.")) continue;
      for (const value of FILE_VALUES) {
        const doc: Record<string, unknown> = {};
        let cur = doc;
        const parts = KEY_TO_PATH[key];
        parts.forEach((part, i) => { if (i === parts.length - 1) cur[part] = value; else { const next: Record<string, unknown> = {}; cur[part] = next; cur = next; } });
        const text = JSON.stringify(doc);
        writeFileSync(join(dir, "config.json"), text);
        const memory: SettingsFile = { ...memoryFile(), read: () => ({ ok: true, content: text }), exists: () => true };
        const outcome = (resolve: () => { value: unknown; source: string }): string => { try { const r = resolve(); return `${r.source}:${JSON.stringify(r.value)}`; } catch (e) { return `err:${(e as Error).message}`; } };
        const a = outcome(() => new ConfigStore(join(dir, "config.json")).resolveWithSource(key));
        const b = outcome(() => new SettingsStore(memory, dirname(String(cli.resolveWithSource("db.path").defaultValue)), {}, NOOP_DIAGNOSTIC_SINK, () => new Intl.DateTimeFormat().resolvedOptions().timeZone).resolveOne(key));
        judged++;
        if (a !== b) diffs.push(`${key} = ${JSON.stringify(value)} in the file: cli=${a} daemon=${b}`);
      }
    }
    expect(judged, "control: the population judged").toBeGreaterThan(80 * FILE_VALUES.length - 1);
    expect(diffs.slice(0, 30)).toEqual([]);
  });

  it("every key judges every probe input the same way: accepted with the same stored value, or refused with the same message", () => {
    const diffs: string[] = [];
    let judged = 0;
    for (const key of SETTINGS_VALID_KEYS) {
      for (const input of INPUTS) {
        const run = (set: () => void, get: () => unknown): string => { try { set(); return `ok:${JSON.stringify(get())}`; } catch (e) { return `err:${(e as Error).message}`; } };
        const a = run(() => { cli.set(key, input); }, () => cli.get(key));
        const b = run(() => { daemon.set(key, input); }, () => daemon.resolveOne(key).value);
        judged++;
        if (a !== b) diffs.push(`${key} <- ${JSON.stringify(input)}: cli=${a} daemon=${b}`);
      }
    }
    expect(judged, "control: the population judged").toBe(SETTINGS_VALID_KEYS.length * INPUTS.length);
    expect(diffs.slice(0, 40)).toEqual([]);
    expect(diffs.length).toBe(0);
  });
});
