// workspaces-goc1 U2 (F3): Every test helper that starts a real daemon disables host-wide memory-watch
// kill authority (OPENRIG_HOST_MEMORY_WATCH_KILL=0), while kill authority remains ON by default in product.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { HOST_MEMORY_WATCH_KILL_ENV, isHostMemoryKillEnabled } from "../src/domain/host-memory-kill.js";
import { testDaemonEnv } from "./helpers/daemon-entrypoint.js";
import { prepareHermeticEnv } from "./helpers/hermetic-env.js";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 9.5 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(9_500) });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");
const SPAWN_CALLEES = new Set(["spawn", "spawnSync", "fork", "execFile", "execFileSync"]);
const ENTRYPOINT_LITERAL = /(^|\/)(src|dist)\/index\.(ts|js)$/;

function namesDaemonEntrypoint(literal: string, pkg: string): boolean {
  if (!ENTRYPOINT_LITERAL.test(literal)) return false;
  return /(^|\/)daemon\//.test(literal) || (pkg === "daemon" && !/(^|\/)(cli|tui|ui)\//.test(literal));
}

function collectTestFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx|mts|mjs|js)$/.test(entry.name)) out.push(full);
    }
  };
  for (const pkg of fs.readdirSync(path.join(REPO_ROOT, "packages"))) {
    const dir = path.join(REPO_ROOT, "packages", pkg, "test");
    if (fs.existsSync(dir)) walk(dir);
  }
  return out.sort();
}

function setsKillOffSwitch(sourceText: string): boolean {
  const sf = ts.createSourceFile("check.ts", sourceText, ts.ScriptTarget.Latest, true);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    // Matches property assignment `OPENRIG_HOST_MEMORY_WATCH_KILL: "0"`
    if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.initializer) && node.initializer.text === "0") {
      const key = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : "";
      if (key === HOST_MEMORY_WATCH_KILL_ENV) found = true;
    }
    // Matches `env.OPENRIG_HOST_MEMORY_WATCH_KILL = "0"`, `process.env["OPENRIG_HOST_MEMORY_WATCH_KILL"] = "0"`, or `??= "0"`
    if (ts.isBinaryExpression(node) && ts.isStringLiteral(node.right) && node.right.text === "0") {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.EqualsToken || op === ts.SyntaxKind.QuestionQuestionEqualsToken) {
        const lhs = node.left;
        if (ts.isPropertyAccessExpression(lhs) && lhs.name.text === HOST_MEMORY_WATCH_KILL_ENV) found = true;
        if (ts.isElementAccessExpression(lhs) && ts.isStringLiteral(lhs.argumentExpression) && lhs.argumentExpression.text === HOST_MEMORY_WATCH_KILL_ENV) {
          found = true;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

// Lossless AST prefilter (workspaces-9bd48): ENTRYPOINT_LITERAL requires "(src|dist)/index.(ts|js)",
// so any TS string/template literal matching it either contains "index." or uses a non-trivial backslash escape.
const STRING_ESCAPE_RE = /\\[^'"\\bfnrtv]/;

function analyzeDaemonSpawner(file: string): {
  readonly rel: string;
  readonly entrypointLiteral: boolean;
  readonly spawnCalls: number;
  readonly setsKillOff: boolean;
} {
  const rel = path.relative(REPO_ROOT, file);
  const pkg = rel.split(path.sep)[1] ?? "";
  const text = fs.readFileSync(file, "utf8");
  if (!text.includes("index.") && !STRING_ESCAPE_RE.test(text)) {
    return { rel, entrypointLiteral: false, spawnCalls: 0, setsKillOff: false };
  }
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const state = { entrypointLiteral: false, spawnCalls: 0 };
  const visit = (node: ts.Node): void => {
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && namesDaemonEntrypoint(node.text, pkg)) {
      state.entrypointLiteral = true;
    }
    if (ts.isCallExpression(node)) {
      const callee = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : "";
      if (SPAWN_CALLEES.has(callee)) state.spawnCalls += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { rel, entrypointLiteral: state.entrypointLiteral, spawnCalls: state.spawnCalls, setsKillOff: state.entrypointLiteral && state.spawnCalls > 0 ? setsKillOffSwitch(text) : false };
}

/** Files that name a daemon entrypoint + call spawn, where no real unpinned daemon starts with kill authority. */
const ALLOWED_WITHOUT_OWN_KILL_SWITCH: Readonly<Record<string, string>> = {
  "packages/daemon/test/test-daemon-loopback-census.test.ts": "raw spawn is the loopback-binding control; inherits vitest hermetic-env.setup.ts which sets OPENRIG_HOST_MEMORY_WATCH_KILL=0",
  "packages/daemon/test/slow-op-recorder-shutdown.test.ts": "real daemon uses spawnDaemonEntrypoint (pinned); module --eval does not startServer",
  "packages/daemon/test/l553-cooperative-pruner.test.ts": "real daemon uses spawnDaemonEntrypoint (pinned); separate spawn does not start a daemon",
  "packages/cli/test/daemon-lifecycle.test.ts": "names daemon/dist/index.js only as a path; spawn is a vi.fn fake, no process starts",
  "packages/daemon/test/daemon-cwd-anchor.test.ts": "reads src/index.ts as text; spawn runs a cwd probe fixture, not the daemon",
  "packages/daemon/test/process-start-clock.test.ts": "reads src/index.ts as text; spawn runs sleep",
};

/** Core daemon-starting test helpers that MUST explicitly set OPENRIG_HOST_MEMORY_WATCH_KILL=0. */
const REQUIRED_DAEMON_HELPERS: readonly string[] = [
  "test/hermetic-env.setup.ts",
  "packages/daemon/test/helpers/daemon-entrypoint.ts",
  "packages/daemon/test/helpers/hermetic-env.ts",
  "packages/daemon/test/helpers/delivery-daemon.ts",
  "packages/daemon/test/helpers/message-pump-census-daemon.ts",
  "packages/daemon/test/instance-home-spelling-startup.test.ts",
];

describe("workspaces-goc1 F3: test daemons disable host memory kill authority while product stays enabled by default", () => {
  it("product default keeps kill authority enabled when OPENRIG_HOST_MEMORY_WATCH_KILL is unset", () => {
    expect(isHostMemoryKillEnabled(undefined)).toBe(true);
    expect(isHostMemoryKillEnabled("")).toBe(true);
    expect(isHostMemoryKillEnabled("1")).toBe(true);
    expect(isHostMemoryKillEnabled("0")).toBe(false);
  });

  it("vitest hermetic setup, spawnDaemonEntrypoint, and prepareHermeticEnv all force OPENRIG_HOST_MEMORY_WATCH_KILL=0", () => {
    expect(process.env[HOST_MEMORY_WATCH_KILL_ENV]).toBe("0");

    const daemonEnv = testDaemonEnv(
      { home: "/tmp/goc1-f3-home" },
      45_678,
      { PATH: process.env["PATH"] ?? "", [HOST_MEMORY_WATCH_KILL_ENV]: "1" },
    );
    expect(daemonEnv[HOST_MEMORY_WATCH_KILL_ENV]).toBe("0");

    const scaffold = prepareHermeticEnv({
      baseEnv: { PATH: process.env["PATH"] ?? "", [HOST_MEMORY_WATCH_KILL_ENV]: "1" },
    });
    try {
      expect(scaffold.env[HOST_MEMORY_WATCH_KILL_ENV]).toBe("0");
    } finally {
      scaffold.cleanup();
    }
  });

  it("census: every daemon-starting test helper sets OPENRIG_HOST_MEMORY_WATCH_KILL=0 (with positive control)", () => {
    // Positive control: a helper lacking the switch is detected as false.
    expect(setsKillOffSwitch('const env = { OPENRIG_NO_PLUGIN_FETCH: "1" };')).toBe(false);
    expect(setsKillOffSwitch('const env = { OPENRIG_HOST_MEMORY_WATCH_KILL: "1" };')).toBe(false);
    expect(setsKillOffSwitch('const env = { OPENRIG_HOST_MEMORY_WATCH_KILL: "0" };')).toBe(true);

    const missingHelpers = REQUIRED_DAEMON_HELPERS.filter((rel) => {
      const full = path.join(REPO_ROOT, rel);
      return !fs.existsSync(full) || !setsKillOffSwitch(fs.readFileSync(full, "utf8"));
    });
    expect(missingHelpers, `daemon-starting test helper lacks ${HOST_MEMORY_WATCH_KILL_ENV}="0"`).toEqual([]);

    const allTestFiles = collectTestFiles();
    expect(allTestFiles.length).toBeGreaterThan(500);
    const spawners = allTestFiles
      .map(analyzeDaemonSpawner)
      .filter((f) => f.entrypointLiteral && f.spawnCalls > 0);
    expect(spawners.map((s) => s.rel)).toContain("packages/daemon/test/helpers/daemon-entrypoint.ts");

    const unprotectedSpawners = spawners
      .filter((s) => !s.setsKillOff && !(s.rel in ALLOWED_WITHOUT_OWN_KILL_SWITCH))
      .map((s) => s.rel);
    expect(
      unprotectedSpawners,
      `test daemon spawner lacks ${HOST_MEMORY_WATCH_KILL_ENV}="0" (would run real host-wide kill sweeps during tests)`,
    ).toEqual([]);
  });
});
