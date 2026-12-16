import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyDeclaredConfigurationToYaml,
  authoredMapping,
  checkDeclaredConfigurations,
  ConfigurationError,
  readDeclaredConfigurations,
  resolveConfiguration,
  stageConfiguration,
} from "../src/lib/bundle-configuration.js";
import { removeOwnedTemp } from "@openrig/daemon/owned-temp";
import { upCommand } from "../src/commands/up.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { must } from "./helpers/must.js";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const STARTER_DIR = nodePath.join(REPO_ROOT, "packages", "daemon", "specs", "rigs", "launch", "starter");
const STARTER_RIG = nodePath.join(STARTER_DIR, "rig.yaml");

function makeRunningLifecycleDeps(): LifecycleDeps {
  return {
    fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    acquireStartLock: () => ({ recordChild: () => undefined, release: () => undefined }),
    spawn: () => { throw new Error("unexpected spawn"); },
    fetch: () => Promise.resolve({ ok: true }),
    kill: () => true,
    readFile: (p: string) => (p === STATE_FILE ? JSON.stringify({ pid: 12345, port: 7373, db: "test.sqlite", startedAt: "2026-12-04T00:00:00Z" }) : null),
    writeFile: () => undefined,
    removeFile: () => undefined,
    exists: (p: string) => p === STATE_FILE,
    mkdirp: () => undefined,
    openForAppend: () => 3,
    isProcessAlive: () => true,
  };
}

describe("HarnessTax 3B.1 (U7) — Declared configurations (--preset / --seat / --runtime)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("F6: starter ships a valid configurations.yaml with recommended, all-claude, and all-codex only (no all-pi / pi)", () => {
    const declared = readDeclaredConfigurations(STARTER_DIR);
    expect(declared).not.toBeNull();
    const starterConfig = must(declared, "starter configurations");
    const authored = authoredMapping(STARTER_RIG);
    expect(() => { checkDeclaredConfigurations(starterConfig, authored); }).not.toThrow();

    expect(Object.keys(starterConfig.presets).sort()).toEqual(["all-claude", "all-codex", "recommended"]);
    expect(Object.keys(must(starterConfig.seats["dev.build"], "dev.build seat").runtimes).sort()).toEqual(["claude-code", "codex"]);
    expect(Object.keys(must(starterConfig.seats["dev.review"], "dev.review seat").runtimes).sort()).toEqual(["claude-code", "codex"]);

    const allClaude = resolveConfiguration(starterConfig, authored, { runtime: "claude-code" });
    expect(allClaude.preset).toBe("all-claude");
    expect(allClaude.mapping).toEqual({ "dev.build": "claude-code", "dev.review": "claude-code" });

    // Starter does not declare pi -> refused loudly
    expect(() => resolveConfiguration(starterConfig, authored, { runtime: "pi" })).toThrow(ConfigurationError);
  });

  it("--runtime maps all non-terminal seats, keeps terminal seats intact, and refuses undeclared runtimes loudly", () => {
    const declared = {
      recommended: "default",
      seats: {
        "dev.lead": { runtimes: { "claude-code": "default", pi: "default" } },
        "dev.qa": { runtimes: { codex: "default", "claude-code": "default" } },
      },
      presets: {
        default: { "dev.lead": "claude-code", "dev.qa": "codex", "ops.shell": "terminal" },
      },
    };
    const authored = { "dev.lead": "claude-code", "dev.qa": "codex", "ops.shell": "terminal" };

    const allClaude = resolveConfiguration(declared, authored, { runtime: "claude-code" });
    expect(allClaude.mapping).toEqual({ "dev.lead": "claude-code", "dev.qa": "claude-code", "ops.shell": "terminal" });

    expect(() => resolveConfiguration(declared, authored, { runtime: "pi" })).toThrow(ConfigurationError);
    expect(() => resolveConfiguration(declared, authored, { runtime: "pi" })).toThrow(/dev\.qa.*can't use 'pi'.*codex, claude-code/);
    expect(() => resolveConfiguration(declared, authored, { preset: "default", runtime: "claude-code" })).toThrow(/cannot combine --preset and --runtime/);
  });

  it("F1: refuses loudly (naming seat and authored model) instead of silently dropping an authored model pin on runtime switch", () => {
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-u7-f1-"));
    tempDirs.push(tmp);
    const rigYaml = `version: "0.2"
name: pinned-team
pods:
  - id: dev
    members:
      - id: review
        agent_ref: "local:agents/qa"
        runtime: codex
        model: gpt-6-astra
        profile: default
        cwd: "."
`;
    const configWithoutModels = `schema: openrig.bundle-configurations/v1
recommended: recommended
seats:
  dev.review:
    runtimes:
      codex: default
      claude-code: default
presets:
  recommended: { dev.review: codex }
  all-claude: { dev.review: claude-code }
`;
    const rigPath = nodePath.join(tmp, "rig.yaml");
    fs.writeFileSync(rigPath, rigYaml, "utf-8");
    fs.writeFileSync(nodePath.join(tmp, "configurations.yaml"), configWithoutModels, "utf-8");

    const declared = must(readDeclaredConfigurations(tmp), "declared configurations");
    const chosen = resolveConfiguration(declared, authoredMapping(rigPath), { preset: "all-claude" });
    expect(() => applyDeclaredConfigurationToYaml(rigYaml, declared, chosen)).toThrow(ConfigurationError);
    expect(() => applyDeclaredConfigurationToYaml(rigYaml, declared, chosen)).toThrow(/dev\.review.*gpt-6-astra.*claude-code/);
    expect(() => stageConfiguration(tmp, rigPath, declared, chosen)).toThrow(/dev\.review.*gpt-6-astra/);
  });

  it("F1: carries declared per-runtime models (and respects explicit null opt-out) without mutating authored model when runtime stays unchanged", () => {
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-u7-f1-models-"));
    tempDirs.push(tmp);
    const rigYaml = `version: "0.2"
name: pinned-team
pods:
  - id: dev
    members:
      - id: build
        agent_ref: "local:agents/dev"
        runtime: claude-code
        profile: default
        cwd: "."
      - id: review
        agent_ref: "local:agents/qa"
        runtime: codex
        model: gpt-6-astra
        profile: default
        cwd: "."
`;
    const configWithModels = `schema: openrig.bundle-configurations/v1
recommended: recommended
seats:
  dev.build:
    runtimes: { claude-code: default, codex: default }
    models: { codex: gpt-6-astra }
  dev.review:
    runtimes: { codex: default, claude-code: default }
    models: { codex: gpt-6-astra, claude-code: claude-opus-4-6 }
presets:
  recommended: { dev.build: claude-code, dev.review: codex }
  all-claude: { dev.build: claude-code, dev.review: claude-code }
  all-codex: { dev.build: codex, dev.review: codex }
`;
    const rigPath = nodePath.join(tmp, "rig.yaml");
    fs.writeFileSync(rigPath, rigYaml, "utf-8");
    fs.writeFileSync(nodePath.join(tmp, "configurations.yaml"), configWithModels, "utf-8");

    const declared = must(readDeclaredConfigurations(tmp), "declared configurations");
    const allClaude = resolveConfiguration(declared, authoredMapping(rigPath), { preset: "all-claude" });
    const { stagingDir, rigSpecPath } = stageConfiguration(tmp, rigPath, declared, allClaude);
    try {
      const staged = parseYaml(fs.readFileSync(rigSpecPath, "utf-8")) as {
        pods: { members: { id: string; runtime: string; model?: string }[] }[];
      };
      const firstStagedPod = must(staged.pods[0], "first staged pod");
      const review = must(firstStagedPod.members.find((m) => m.id === "review"), "review member");
      expect(review.runtime).toBe("claude-code");
      expect(review.model).toBe("claude-opus-4-6");
    } finally {
      removeOwnedTemp(stagingDir);
    }

    // Staying on authored runtime preserves authored model
    const seatOnly = resolveConfiguration(declared, authoredMapping(rigPath), { seats: ["dev.build=codex"] });
    const transformed = parseYaml(applyDeclaredConfigurationToYaml(rigYaml, declared, seatOnly)) as {
      pods: { members: { id: string; runtime: string; model?: string }[] }[];
    };
    const firstTransformedPod = must(transformed.pods[0], "first transformed pod");
    expect(firstTransformedPod.members.find((m) => m.id === "build")?.model).toBe("gpt-6-astra");
    expect(firstTransformedPod.members.find((m) => m.id === "review")?.model).toBe("gpt-6-astra");

    // Starter's explicit `claude-code: null` clears gpt-6-astra intentionally when switching dev.review to claude-code
    const starterDecl = must(readDeclaredConfigurations(STARTER_DIR), "starter declared configurations");
    const starterClaude = resolveConfiguration(starterDecl, authoredMapping(STARTER_RIG), { preset: "all-claude" });
    const starterTransformed = parseYaml(applyDeclaredConfigurationToYaml(fs.readFileSync(STARTER_RIG, "utf-8"), starterDecl, starterClaude)) as {
      pods: { members: { id: string; runtime: string; model?: string }[] }[];
    };
    const firstStarterPod = must(starterTransformed.pods[0], "first starter pod");
    expect(firstStarterPod.members.find((m) => m.id === "review")?.runtime).toBe("claude-code");
    expect(firstStarterPod.members.find((m) => m.id === "review")?.model).toBeUndefined();
  });

  it("U1 + F2 + F3: `rig up` on a local spec and on a library spec sends the real spec path, real specSourceRef, untouched cwdOverride, and configuration choice", async () => {
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-u7-up-"));
    tempDirs.push(tmp);
    const localRigPath = nodePath.join(tmp, "rig.yaml");
    fs.writeFileSync(localRigPath, `version: "0.2"
name: local-team
pods:
  - id: dev
    members:
      - id: build
        agent_ref: "local:agents/dev"
        runtime: claude-code
        profile: default
        cwd: "./workspace-a"
`, "utf-8");
    fs.writeFileSync(nodePath.join(tmp, "configurations.yaml"), `schema: openrig.bundle-configurations/v1
recommended: recommended
seats:
  dev.build:
    runtimes: { claude-code: default, codex: default }
presets:
  recommended: { dev.build: claude-code }
  all-codex: { dev.build: codex }
`, "utf-8");

    const postedBodies: Record<string, unknown>[] = [];
    const fakeClient = new DaemonClient("http://127.0.0.1:7373");
    vi.spyOn(fakeClient, "get").mockImplementation((path: string) => {
      if (path.startsWith("/api/specs/library")) {
        return Promise.resolve({
          status: 200,
          data: [{
            id: "starter",
            name: "starter",
            kind: "rig",
            sourceType: "builtin",
            sourcePath: STARTER_RIG,
            linkPath: "/library/links/starter/rig.yaml",
          }],
        });
      }
      if (path === "/api/rigs/summary" || path.startsWith("/api/rigs/summary?")) {
        return Promise.resolve({ status: 200, data: [] });
      }
      if (path === "/api/info") {
        return Promise.resolve({ status: 200, data: { installRoot: "/some/other/install" } });
      }
      return Promise.resolve({ status: 200, data: {} });
    });
    vi.spyOn(fakeClient, "post").mockImplementation((_path: string, body?: unknown) => {
      const record = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      postedBodies.push(record);
      return Promise.resolve({
        status: 200,
        data: { status: record["plan"] ? "planned" : "completed", stages: [], rigId: "rig-1", errors: [], warnings: [] },
      });
    });

    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    // 1. Local spec with --preset all-codex (NO temp path, NO cwdOverride fabricated!)
    const cmdLocal = upCommand({ lifecycleDeps: makeRunningLifecycleDeps(), clientFactory: () => fakeClient });
    await cmdLocal.parseAsync(["node", "rig", localRigPath, "--preset", "all-codex", "--json"]);
    expect(process.exitCode).toBeUndefined();
    expect(postedBodies[0]?.["sourceRef"]).toBe(localRigPath);
    expect(postedBodies[0]?.["cwdOverride"]).toBeUndefined();
    expect(postedBodies[0]?.["configuration"]).toEqual({ preset: "all-codex" });

    // 2. Library spec (`starter`) with --preset all-claude (real sourcePath + real library linkPath preserved!)
    const cmdLib = upCommand({ lifecycleDeps: makeRunningLifecycleDeps(), clientFactory: () => fakeClient });
    await cmdLib.parseAsync(["node", "rig", "starter", "--preset", "all-claude", "--json"]);
    expect(process.exitCode).toBeUndefined();
    expect(postedBodies[1]?.["sourceRef"]).toBe(STARTER_RIG);
    expect(postedBodies[1]?.["specSourceRef"]).toBe("/library/links/starter/rig.yaml");
    expect(postedBodies[1]?.["configuration"]).toEqual({ preset: "all-claude" });
  });

  it("F4 + F5: `rig up` refuses --preset/--seat/--runtime loudly with --host and with .rigbundle", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    // F4: --host with --preset refuses loudly without dispatching remote op
    const cmdHost = upCommand({
      lifecycleDeps: makeRunningLifecycleDeps(),
      clientFactory: () => { throw new Error("should not dial local or remote daemon"); },
    });
    await cmdHost.parseAsync(["node", "rig", "starter", "--host", "sparky", "--preset", "all-claude", "--json"]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(must(logs[0], "JSON log output"))).toMatchObject({ ok: false, code: "configuration_not_supported_remote" });

    // F5: .rigbundle with --preset refuses loudly with configuration_not_applicable
    process.exitCode = undefined;
    logs.length = 0;
    const fakeClient = new DaemonClient("http://127.0.0.1:7373");
    vi.spyOn(fakeClient, "get").mockResolvedValue({ status: 200, data: {} });
    vi.spyOn(fakeClient, "post").mockImplementation(() => { throw new Error("should not call /api/up for .rigbundle with --preset"); });
    const cmdBundle = upCommand({ lifecycleDeps: makeRunningLifecycleDeps(), clientFactory: () => fakeClient });
    await cmdBundle.parseAsync(["node", "rig", "/tmp/demo.rigbundle", "--preset", "all-claude", "--json"]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(must(logs[0], "JSON log output"))).toMatchObject({ ok: false, code: "configuration_not_applicable" });
    expect(logs[0]).toContain("rig bundle create --preset/--seat");
  });
});
