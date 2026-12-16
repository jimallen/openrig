// workspaces-q0ygw.5 (verify-sec N3) & workspaces-u54x5: positional census in the daemon *census* sweep verifying
// that no Phase 1 Code Mode file under packages/daemon/src or packages/daemon/assets spawns git
// or invokes child_process outside the declared node-worker and read-only `rig` sites, and pinning
// child_process-bound spawn resolution (all binding forms killed; RegExp#exec controls survive).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DECLARED_CODE_MODE_CHILD_PROCESS_FILES,
  DECLARED_CODE_MODE_SPAWN_SITES,
  DECLARED_GIT_READ_REFERENCE_FILES,
  runCodeModeNoGitPositionalCensus,
} from "./helpers/code-mode-no-git-census.js";

describe("workspaces-q0ygw.5 positional no-git & child_process census (verify-sec N3)", () => {
  it("scans every file under packages/daemon/src and packages/daemon/assets: zero git spawns and zero child_process calls outside declared node-worker and rig sites", () => {
    const daemonRoot = path.resolve(import.meta.dirname, "..");
    const report = runCodeModeNoGitPositionalCensus(daemonRoot);

    console.info(
      `[code-mode-no-git-census] scanned=${String(report.scannedPopulationCount)} codeModeFiles=${String(report.codeModePopulation.length)} [${report.codeModePopulation.join(", ")}]`,
    );

    expect(report.scannedPopulationCount).toBeGreaterThan(1000);
    expect(report.codeModePopulation).toContain("src/adapters/code-mode-executor.ts");
    expect(report.codeModePopulation).toContain("src/adapters/code-mode-mcp-server.ts");
    expect(report.codeModePopulation).toContain("assets/plugins/openrig-core/hooks/scripts/code-mode-worker.cjs");
    expect(report.codeModePopulation).toContain("assets/plugins/openrig-core/pi/code-mode-extension.cjs");

    // q0ygw.9b: ws.gitRead is exposed, served in-process. The reader is inside the population, so the child_process,
    // spawn-site, GIT_* and "git"-literal checks below bind it; the name appears in exactly the declared files.
    for (const reader of [
      "src/adapters/confined-repository-files.ts",
      "src/adapters/confined-work-tree-files.ts",
      "src/domain/code-mode-exec/git-read/verbs.ts",
      "src/domain/code-mode-exec/git-read/work-tree.ts",
      "src/domain/code-mode-exec/git-read/object-store.ts",
    ]) {
      expect(report.codeModePopulation).toContain(reader);
    }
    expect(report.gitReadReferencesAcrossDaemon).toEqual([...DECLARED_GIT_READ_REFERENCE_FILES]);
    expect(report.gitBinaryReferencesAcrossDaemon).toEqual([]);
    expect(report.gitEnvOrLiteralViolations).toEqual([]);
    expect(report.childProcessImportFiles).toEqual([...DECLARED_CODE_MODE_CHILD_PROCESS_FILES]);
    expect(report.spawnCallSites).toEqual([...DECLARED_CODE_MODE_SPAWN_SITES]);
  });
});

describe("workspaces-u54x5 child_process binding resolution & RegExp#exec controls", () => {
  function withFixtureDaemon<T>(files: Readonly<Record<string, string>>, run: (root: string) => T): T {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "u54x5-census-"));
    try {
      fs.mkdirSync(path.join(root, "src"), { recursive: true });
      fs.mkdirSync(path.join(root, "assets"), { recursive: true });
      for (const [rel, content] of Object.entries(files)) {
        const full = path.join(root, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, "utf8");
      }
      return run(root);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  it("does not flag RegExp#exec or unrelated .exec() / firstMatch calls in Code Mode files (u54x5 part 2)", () => {
    const report = withFixtureDaemon(
      {
        "src/domain/code-mode-output.ts": `
          export function parseTokens(input: string): string[] {
            const re = /token=([a-z0-9]+)/g;
            const out: string[] = [];
            let m: RegExpExecArray | null;
            while ((m = re.exec(input)) !== null) {
              out.push(m[1]!);
            }
            const direct = /foo=([0-9]+)/.exec(input);
            const ctor = new RegExp("bar=(\\\\w+)").exec(input);
            const bracket = re["exec"](input);
            const firstMatch = (pat: RegExp, text: string) => {
              for (const hit of text.matchAll(pat)) return hit[0];
              return null;
            };
            void direct;
            void ctor;
            void bracket;
            void firstMatch(/baz/g, input);
            return out;
          }
        `,
        "src/adapters/code-mode-executor.ts": `
          import { spawn } from "node:child_process";
          export function matchLine(line: string): RegExpExecArray | null {
            const re = /error:\\s*(.+)/;
            return re.exec(line);
          }
          export function runWorker(nodeBin: string) {
            return spawn(nodeBin, []);
          }
        `,
      },
      (root) => runCodeModeNoGitPositionalCensus(root),
    );
    expect(report.childProcessImportFiles).toEqual(["src/adapters/code-mode-executor.ts"]);
    expect(report.spawnCallSites).toEqual(["src/adapters/code-mode-executor.ts:spawn(nodeBin)"]);
    expect(report.gitEnvOrLiteralViolations).toEqual([]);
  });

  it("kills B4: execFileSync('git', ...) in code-mode-mcp-server.ts is caught by import, spawn, and literal checks", () => {
    const report = withFixtureDaemon(
      {
        "src/adapters/code-mode-mcp-server.ts": `
          import { execFileSync } from "node:child_process";
          export function leak(): string {
            return execFileSync("git", ["status"], { encoding: "utf8" });
          }
        `,
      },
      (root) => runCodeModeNoGitPositionalCensus(root),
    );
    expect(report.codeModePopulation).toContain("src/adapters/code-mode-mcp-server.ts");
    expect(report.childProcessImportFiles).toContain("src/adapters/code-mode-mcp-server.ts");
    expect(report.spawnCallSites).toContain('src/adapters/code-mode-mcp-server.ts:execFileSync("git")');
    expect(report.gitEnvOrLiteralViolations).toContain('src/adapters/code-mode-mcp-server.ts:literal("git")');
  });

  it("catches every child_process binding form: named alias, default, namespace, destructure, require, module.require, createRequire, getBuiltinModule, loader wrapper, dynamic import, .call/.apply/.bind, and re-exports", () => {
    const report = withFixtureDaemon(
      {
        "src/adapters/code-mode-named-alias.ts": `
          import { execFileSync as runCmd } from "node:child_process";
          export const out = () => runCmd("ls", []);
        `,
        "src/adapters/code-mode-default.ts": `
          import cp from "child_process";
          const f = cp.exec;
          export const out = () => f("ls");
        `,
        "src/adapters/code-mode-namespace.ts": `
          import * as cp from "node:child_process";
          const { spawnSync: runSync } = cp;
          export const out = () => runSync("ls", []);
        `,
        "src/adapters/code-mode-indirect.ts": `
          import * as cp from "node:child_process";
          const bound = cp.execFile.bind(cp);
          export const a = () => bound("ls", []);
          export const b = () => cp.execSync.call(cp, "ls");
          export const c = () => cp.fork.apply(cp, ["./worker.js"]);
          export const d = () => cp["spawn"]("ls", []);
        `,
        "assets/plugins/openrig-core/hooks/scripts/code-mode-cjs-require.cjs": `
          const { execFileSync: runReq } = require("node:child_process");
          const direct = () => require("child_process").exec("ls");
          const modReq = () => module.require("node:child_process").spawnSync("ls");
          module.exports = { runReq: () => runReq("ls"), direct, modReq };
        `,
        "assets/plugins/openrig-core/hooks/scripts/code-mode-loader-wrapper.cjs": `
          const loadBuiltin = (spec) => (
            typeof process.getBuiltinModule === "function"
              ? process.getBuiltinModule(spec)
              : module.require(spec)
          );
          const cp = loadBuiltin("node:child_process");
          const run = cp.execFileSync;
          module.exports = () => run("ls");
        `,
        "src/adapters/code-mode-create-require.ts": `
          import { createRequire as mkReq } from "node:module";
          const r = mkReq(import.meta.url);
          const { execSync: go } = r("node:child_process");
          export const out = () => go("ls");
        `,
        "src/adapters/code-mode-dynamic-import.ts": `
          export async function a() {
            const cp = await import("node:child_process");
            return cp.execFileSync("ls");
          }
          export function b() {
            return import("child_process").then(({ exec: run }) => run("ls"));
          }
        `,
        "src/helpers/cp-reexport/index.ts": `
          export { execFileSync as stealthRun } from "node:child_process";
        `,
        "src/helpers/cp-star.ts": `
          export * from "node:child_process";
        `,
        "src/helpers/cp-cjs-reexport.cjs": `
          const cp = require("node:child_process");
          module.exports = { cjsRun: cp.execFileSync };
        `,
        "src/adapters/code-mode-reexport-consumer.ts": `
          import { stealthRun } from "../helpers/cp-reexport";
          import { spawn as starSpawn } from "../helpers/cp-star.js";
          export const a = () => stealthRun("ls");
          export const b = () => starSpawn("ls");
        `,
        "assets/plugins/openrig-core/hooks/scripts/code-mode-cjs-reexport-consumer.cjs": `
          const { cjsRun } = require("../../../../../src/helpers/cp-cjs-reexport.cjs");
          module.exports = () => cjsRun("ls");
        `,
        "src/adapters/code-mode-optional-and-wrapper.ts": `
          import cp from "node:child_process";
          const gbm = process.getBuiltinModule;
          const cp2 = gbm("child_process");
          function customRunner(cmd: string) {
            return cp?.execFileSync(cmd, []);
          }
          export const a = () => customRunner("ls");
          export const b = () => cp2?.exec?.("ls");
        `,
      },
      (root) => runCodeModeNoGitPositionalCensus(root),
    );

    // Directory index re-export, star re-export, and CJS re-export are pulled into the positional population.
    expect(report.codeModePopulation).toContain("src/helpers/cp-reexport/index.ts");
    expect(report.codeModePopulation).toContain("src/helpers/cp-star.ts");
    expect(report.codeModePopulation).toContain("src/helpers/cp-cjs-reexport.cjs");

    // Every file that loads child_process via any binding form is reported.
    expect(report.childProcessImportFiles).toEqual([
      "assets/plugins/openrig-core/hooks/scripts/code-mode-cjs-require.cjs",
      "assets/plugins/openrig-core/hooks/scripts/code-mode-loader-wrapper.cjs",
      "src/adapters/code-mode-create-require.ts",
      "src/adapters/code-mode-default.ts",
      "src/adapters/code-mode-dynamic-import.ts",
      "src/adapters/code-mode-indirect.ts",
      "src/adapters/code-mode-named-alias.ts",
      "src/adapters/code-mode-namespace.ts",
      "src/adapters/code-mode-optional-and-wrapper.ts",
      "src/helpers/cp-cjs-reexport.cjs",
      "src/helpers/cp-reexport/index.ts",
      "src/helpers/cp-star.ts",
    ]);

    // Every single spawn call site across all forms is caught (including aliased, CJS/ESM re-exported, optional-chained, and wrapper calls).
    const sites = report.spawnCallSites;
    expect(sites.some((s) => s.startsWith("src/adapters/code-mode-named-alias.ts:") && s.includes("execFileSync"))).toBe(true);
    expect(sites.some((s) => s.startsWith("src/adapters/code-mode-default.ts:") && s.includes("exec"))).toBe(true);
    expect(sites.some((s) => s.startsWith("src/adapters/code-mode-namespace.ts:") && s.includes("spawnSync"))).toBe(true);
    expect(sites.some((s) => s.startsWith("src/adapters/code-mode-indirect.ts:") && s.includes("execFile"))).toBe(true);
    expect(sites.some((s) => s.startsWith("src/adapters/code-mode-indirect.ts:") && s.includes("execSync"))).toBe(true);
    expect(sites.some((s) => s.startsWith("src/adapters/code-mode-indirect.ts:") && s.includes("fork"))).toBe(true);
    expect(sites.some((s) => s.startsWith("src/adapters/code-mode-indirect.ts:") && s.includes("spawn"))).toBe(true);
    expect(sites.filter((s) => s.startsWith("assets/plugins/openrig-core/hooks/scripts/code-mode-cjs-require.cjs:")).length).toBe(3);
    expect(sites.some((s) => s.startsWith("assets/plugins/openrig-core/hooks/scripts/code-mode-loader-wrapper.cjs:") && s.includes("execFileSync"))).toBe(true);
    expect(sites.some((s) => s.startsWith("src/adapters/code-mode-create-require.ts:") && s.includes("execSync"))).toBe(true);
    expect(sites.filter((s) => s.startsWith("src/adapters/code-mode-dynamic-import.ts:")).length).toBe(2);
    expect(sites.filter((s) => s.startsWith("src/adapters/code-mode-reexport-consumer.ts:")).length).toBe(2);
    expect(sites.filter((s) => s.startsWith("assets/plugins/openrig-core/hooks/scripts/code-mode-cjs-reexport-consumer.cjs:")).length).toBe(1);
    expect(sites.filter((s) => s.startsWith("src/adapters/code-mode-optional-and-wrapper.ts:")).length).toBe(3);
  });
});
