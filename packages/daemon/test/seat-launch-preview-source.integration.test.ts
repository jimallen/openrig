// @gate-subprocess-targets: packages/cli/src/index.ts, packages/daemon/src/index.ts
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type HermeticScaffold } from "./helpers/hermetic-env.js";
import { installTrustedScenario, prepareTrustedHermeticEnv } from "./helpers/trusted-scaffold.js";
import { runRig, spawnScenarioDaemon, type ScenarioDaemon } from "./helpers/scenario-daemon.js";
import { findHc, startHcScratch, type HcScratch } from "./helpers/hc-scratch.js";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";

const here = dirname(fileURLToPath(import.meta.url));
const rigBin = resolve(here, "../../cli/dist/bin-wrapper.js");
const topology = resolve(here, "../../test-system/scenarios/dev-pair-stub.yaml");

describe.runIf(findHc() !== null)("fresh launch preview source refusal through private daemon and CLI", () => {
  let core: HcScratch | undefined;
  let scaffold: HermeticScaffold | undefined;
  let daemon: ScenarioDaemon | undefined;
  let spec: string;
  let original: string;
  const rig = (args: string[]) => runRig(args, must(daemon).readEnv, rigBin, 180_000 * MAX_LOAD_SCALE);
  beforeAll(async () => {
    core = startHcScratch();
    scaffold = prepareTrustedHermeticEnv({ baseEnv: { PATH: process.env["PATH"], TERM: "xterm-256color", SHELL: "/bin/bash" } });
    Object.assign(scaffold.env, { HC_SESSION: core.session, XDG_RUNTIME_DIR: core.env["XDG_RUNTIME_DIR"], HC_SOCKET: core.socketPath });
    daemon = await spawnScenarioDaemon(scaffold, { rigBin });
    const cwd = join(scaffold.root, "project");
    mkdirSync(cwd);
    spec = installTrustedScenario(scaffold, topology);
    original = readFileSync(spec, "utf8");
    const up = await rig(["up", spec, "--cwd", cwd, "--json", "--yes"]);
    expect(up.code, JSON.stringify(up)).toBe(0);
  }, 200_000 * MAX_LOAD_SCALE);
  afterAll(async () => {
    try { if (daemon) await rig(["down", "dev-pair-stub", "--json", "--force"]); } finally {
      try { await daemon?.stop(); scaffold?.cleanup(); } finally { core?.cleanup(); }
    }
  }, 60_000 * MAX_LOAD_SCALE);
  it.each(([
    ["deleted", "startup_source_unavailable", ["no longer exists"]],
    ["preflight", "startup_source_unavailable", ["preflight"]],
    ["runtime", "startup_source_changed", ["runtime", "stub", "claude-code"]],
    ["agent", "startup_source_changed", ["agent_ref", "local:agents/impl", "local:agents/qa"]],
    ["profile", "startup_source_changed", ["profile", "default", "other"]],
  ] as const).flatMap(([kind, code, details]) => [true, false].map(json => ({ kind, code, details, json }))))("reports $kind (json=$json)", async ({ kind, code, details, json }) => {
    writeFileSync(spec, original);
    const culture = join(dirname(spec), "culture.md");
    const oldCulture = readFileSync(culture, "utf8");
    try {
      if (kind === "deleted") unlinkSync(spec);
      if (kind === "preflight") writeFileSync(culture, "x".repeat(300 * 1024));
      if (kind === "runtime") writeFileSync(spec, original.replace("runtime: stub", "runtime: claude-code"));
      if (kind === "agent") writeFileSync(spec, original.replace("local:agents/impl", "local:agents/qa"));
      if (kind === "profile") writeFileSync(spec, original.replace("profile: default", "profile: other"));
      {
        const result = await rig(["seat", "launch", "dev-impl@dev-pair-stub", "--fresh", "--stop", "--plan", ...(json ? ["--json"] : [])]);
        expect(result.code, JSON.stringify(result)).not.toBe(0);
        const output = json ? (JSON.parse(result.stdout) as { code: string; message: string }) : null;
        if (output) expect(output.code).toBe(code);
        const message = output?.message ?? result.stderr;
        expect(message).toContain(spec);
        for (const detail of details) expect(message).toContain(detail);
      }
    } finally { writeFileSync(spec, original); writeFileSync(culture, oldCulture); }
  }, 180_000 * MAX_LOAD_SCALE);
});
