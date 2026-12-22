import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildRetentionPlan,
  classifyDeployEntries,
  classifyGateEntries,
  classifyRuntimeSeatDirs,
  classifyWorkspaceEntries,
  DAY_MS,
  executeRetentionPlan,
  EXIT_ERROR,
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_USAGE,
  extractDeployRecordMeta,
  formatBytes,
  formatHumanPlan,
  HOUR_MS,
  isReferencedByActiveProcess,
  main,
  parseArgs,
  parseLiveInstallCommit,
  parseLsofFieldNames,
  parseRigPsNodesJson,
  readActiveProcessPathsFromHost,
  readLiveDeployInfoFromHost,
  readProcActivePaths,
  sanitizeSessionForPath,
  verifyNoSymlinkEscape,
} from "./disk-retention.mjs";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const OLD_10D = NOW - 10 * DAY_MS;
const RECENT_2D = NOW - 2 * DAY_MS;
const OLD_36H = NOW - 36 * HOUR_MS;
const RECENT_6H = NOW - 6 * HOUR_MS;
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * @typedef {{
 *   apply: boolean,
 *   sections?: string[],
 *   refused: boolean,
 *   refusals: string[],
 *   totalBytes: number,
 *   byCategory: Record<string, { count: number, bytes: number }>,
 *   retiredByAbsence: Array<{
 *     category: string,
 *     folderName: string,
 *     folderPath: string,
 *     candidateCount: number,
 *     sizeBytes: number,
 *     reason: string,
 *   }>,
 *   unreadable: Array<{ category: string, candidatePath: string, path: string, error: string }>,
 *   candidates: Array<{ category: string, path: string, sizeBytes: number, ageDays: number }>,
 *   keptCount: number,
 *   results?: Array<{ path: string, category: string, sizeBytes: number, ok: boolean, error?: string }>,
 * }} JsonPlanOutput
 */

/**
 * Parse non-help retention options and assert `help === false` so tests narrow the union without casts.
 * @param {readonly string[]} argv
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [defaultHome]
 * @returns {import("./disk-retention.mjs").ParsedRetentionOptions}
 */
function parseRunOptions(argv, env = {}, defaultHome = "") {
  const opts = parseArgs(argv, env, defaultHome);
  if (opts.help) assert.fail("expected non-help retention options");
  return opts;
}

/**
 * @param {string} raw
 * @returns {JsonPlanOutput}
 */
function parseJsonPlan(raw) {
  /** @type {JsonPlanOutput} */
  const parsed = JSON.parse(raw);
  return parsed;
}

/**
 * @param {string} filePath
 * @param {string} content
 * @param {number} mtimeMs
 */
function touchWithAge(filePath, content, mtimeMs) {
  writeFileSync(filePath, content);
  const t = new Date(mtimeMs);
  utimesSync(filePath, t, t);
}

/**
 * @param {string} dirPath
 * @param {number} mtimeMs
 */
function setDirMtime(dirPath, mtimeMs) {
  const t = new Date(mtimeMs);
  utimesSync(dirPath, t, t);
}

test("parseArgs parses defaults, env OPENRIG_HOME, injected defaultHome, flags, and rejects empty --live-seats / invalid inputs", () => {
  const fromEnv = parseRunOptions([], { OPENRIG_HOME: "/custom/openrig" }, "/ignored/home");
  assert.equal(fromEnv.help, false);
  assert.equal(fromEnv.apply, false);
  assert.equal(fromEnv.json, false);
  assert.equal(fromEnv.openrigHome, "/custom/openrig");
  assert.equal(fromEnv.workspacesDir, null);
  assert.equal(fromEnv.keepDeploys, 10);
  assert.equal(fromEnv.deployMinAgeHours, 24);
  assert.equal(fromEnv.minAgeDays, 7);
  assert.equal(fromEnv.gatesMinAgeDays, 7);
  assert.equal(fromEnv.keepGates, 20);
  assert.equal(fromEnv.liveSeatsOverride, null);

  const fromHome = parseRunOptions([], {}, "/srv/example-user");
  assert.equal(fromHome.openrigHome, "/srv/example-user/.openrig");

  const custom = parseRunOptions([
    "--openrig-home", "/tmp/or",
    "--workspaces-dir", "/tmp/ws",
    "--keep-deploys", "5",
    "--deploy-min-age-hours", "12",
    "--min-age-days", "14",
    "--gates-min-age-days", "3",
    "--keep-gates", "10",
    "--trash-dir", "/tmp/trash",
    "--live-seats", "exec-cos@openrig, verify-qa@openrig",
    "--json",
    "--verbose",
    "--apply",
  ], {}, "/srv/example-user");
  assert.equal(custom.apply, true);
  assert.equal(custom.json, true);
  assert.equal(custom.verbose, true);
  assert.equal(custom.keepDeploys, 5);
  assert.equal(custom.deployMinAgeHours, 12);
  assert.equal(custom.minAgeDays, 14);
  assert.equal(custom.gatesMinAgeDays, 3);
  assert.equal(custom.keepGates, 10);
  assert.deepEqual(custom.liveSeatsOverride, ["exec-cos@openrig", "verify-qa@openrig"]);

  assert.deepEqual(parseArgs(["--help"], {}, "/srv/example-user"), { help: true });

  // N2: empty --live-seats must be refused so it cannot bypass fail-closed live-seat checks.
  assert.throws(() => parseArgs(["--live-seats", ""], {}, "/srv/example-user"), /requires at least one non-empty seat name/);
  assert.throws(() => parseArgs(["--live-seats", " , , "], {}, "/srv/example-user"), /requires at least one non-empty seat name/);

  assert.throws(() => parseArgs([], {}, ""), /OPENRIG_HOME.*required/);
  assert.throws(() => parseArgs(["--keep-deploys", "0"], {}, "/srv/example-user"), /integer >= 1/);
  assert.throws(() => parseArgs(["--min-age-days", "-1"], {}, "/srv/example-user"), /integer >= 0/);
  assert.throws(() => parseArgs(["--keep-gates", "abc"], {}, "/srv/example-user"), /integer >= 0/);
  assert.throws(() => parseArgs(["--openrig-home"], {}, "/srv/example-user"), /requires a value/);
  assert.throws(() => parseArgs(["--openrig-home", "--apply"], {}, "/srv/example-user"), /requires a value/);
  assert.throws(() => parseArgs(["--bogus"], {}, "/srv/example-user"), /unknown argument/);
});

test("parseArgs and main reject an undefined argv entry fail-closed with EXIT_USAGE and zero moves (review-334)", () => {
  assert.throws(
    () => parseArgs(["--openrig-home", "/tmp/or", "--apply", undefined], {}, "/srv/example-user"),
    /unknown argument: undefined/,
  );
  assert.throws(
    () => parseArgs([undefined], {}, "/srv/example-user"),
    /unknown argument: undefined/,
  );

  const base = mkdtempSync(join(tmpdir(), "xdez-undef-argv-"));
  try {
    const orHome = join(base, "openrig");
    const trashDir = join(base, "trash");
    const retiredSeat = join(orHome, "state", "pi", "retired-seat@openrig");
    mkdirSync(retiredSeat, { recursive: true });
    touchWithAge(join(retiredSeat, "state.db"), "bulk", OLD_10D);
    setDirMtime(retiredSeat, OLD_10D);

    let readerCalls = 0;
    let trashFactoryCalls = 0;
    /** @type {string[]} */
    const out = [];
    /** @type {string[]} */
    const errs = [];
    const rc = main(
      ["--openrig-home", orHome, "--trash-dir", trashDir, "--apply", undefined],
      {
        nowMs: NOW,
        readLiveSeats: () => { readerCalls += 1; return [{ session: "exec-cos@openrig", runtime: "claude-code" }]; },
        readActivePaths: () => { readerCalls += 1; return []; },
        readLiveDeployInfo: () => { readerCalls += 1; return { liveInstallCommit: null, protectedDeployNames: [], protectedDeployPaths: [] }; },
        trashAdapterFactory: () => { trashFactoryCalls += 1; return () => {}; },
        log: (s) => out.push(s),
        logErr: (s) => errs.push(s),
      },
    );
    assert.equal(rc, EXIT_USAGE, `expected EXIT_USAGE, got ${rc} (stdout: ${out.join("\n")})`);
    assert.equal(out.length, 0, "must not print APPLY or a retention plan on malformed argv");
    assert.ok(errs.some((line) => line.includes("unknown argument: undefined")), errs.join("\n"));
    assert.equal(readerCalls, 0, "must fail before inspecting seats, processes, or deploys");
    assert.equal(trashFactoryCalls, 0, "must not construct trash adapter on usage error");
    assert.equal(existsSync(join(retiredSeat, "state.db")), true, "expired candidate must remain untouched");
    assert.equal(existsSync(trashDir), false, "trashDir must not be created");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("sanitizeSessionForPath mirrors daemon codex-seat-home hashing for long and special session names (F3)", async () => {
  /** @type {[input: string, expected: string | null][]} */
  const cases = [
    ["short@rig", "short@rig"],
    ["exec-cos@openrig", "exec-cos@openrig"],
    ["exec-cos@jims-team-eztrack", "exec-cos@jims-t-16e442b0"],
    ["verify-qa@jims-team-rfp-rulz", null],
    ["a-very-long-session-name-without-at-sign", null],
    ["weird/name:with spaces@my-rig-extra-long", null],
  ];
  assert.equal(sanitizeSessionForPath("short@rig"), "short@rig");
  assert.equal(sanitizeSessionForPath("exec-cos@jims-team-eztrack"), "exec-cos@jims-t-16e442b0");

  // Pin exact byte parity against the daemon's compiled codex-seat-home module (fail loudly if dist is missing).
  const builtDaemonCodex = join(REPO_ROOT, "packages", "daemon", "dist", "domain", "provider", "codex", "codex-seat-home.js");
  assert.ok(
    existsSync(builtDaemonCodex),
    `daemon dist missing at ${builtDaemonCodex}; run \`npm run build -w packages/daemon\` so F3 parity is verified`,
  );
  const mod = await import(builtDaemonCodex);
  for (const [input, expected] of cases) {
    assert.equal(sanitizeSessionForPath(input), mod.sanitizeSessionForPath(input), `mismatch for ${input}`);
    if (expected !== null) assert.equal(sanitizeSessionForPath(input), expected);
  }
});

test("parseRigPsNodesJson, parseLiveInstallCommit, parseLsofFieldNames, and extractDeployRecordMeta parse real schemas", () => {
  const payload = JSON.stringify([
    { canonicalSessionName: "exec-cos@openrig", runtime: "claude-code", sessionStatus: "running", lifecycleState: "running" },
    { canonicalSessionName: "qual-pi@pi-qual", runtime: "pi", sessionStatus: "detached", lifecycleState: "recoverable" },
    { canonicalSessionName: "old-seat@openrig", runtime: "codex", sessionStatus: "exited", lifecycleState: "retired" },
    { canonicalSessionName: "del-seat@openrig", runtime: "pi", sessionStatus: "deleted", lifecycleState: "deleted" },
  ]);
  assert.deepEqual(parseRigPsNodesJson(payload), [
    { session: "exec-cos@openrig", runtime: "claude-code" },
    { session: "qual-pi@pi-qual", runtime: "pi" },
  ]);
  assert.equal(parseRigPsNodesJson("not-json"), null);
  assert.equal(parseRigPsNodesJson("{}"), null);

  assert.equal(parseLiveInstallCommit("0.6.10 (542a1e4e)\n"), "542a1e4e");
  assert.equal(parseLiveInstallCommit("no-commit-here"), null);

  const lsofPaths = parseLsofFieldNames("p123\nf3\nn/private/tmp/a/held.log\nf4\nn/srv/open/b.db\nnTCP *:80\n");
  assert.ok(lsofPaths.includes("/private/tmp/a/held.log"));
  assert.ok(lsofPaths.includes("/tmp/a/held.log"));
  assert.ok(lsofPaths.includes("/srv/open/b.db"));
  assert.equal(lsofPaths.some((p) => p.includes("TCP")), false);

  const meta = extractDeployRecordMeta(JSON.stringify({
    target: "542a1e4e2b0adaff85dd3bbe1ab20c7bbb57005a",
    steps: {
      before_install: {
        rollback: {
          cliBackup: { path: "/srv/or/rsi/deploys/release-9c06f-host/openrig-cli-0.6.10.tgz" },
          dbBackup: { path: "/srv/or/rsi/deploys/release-542a1-host/openrig-before.sqlite" },
        },
      },
    },
  }));
  assert.equal(meta.targetCommit, "542a1e4e2b0adaff85dd3bbe1ab20c7bbb57005a");
  assert.deepEqual(meta.rollbackPaths, [
    "/srv/or/rsi/deploys/release-9c06f-host/openrig-cli-0.6.10.tgz",
    "/srv/or/rsi/deploys/release-542a1-host/openrig-before.sqlite",
  ]);
});

test("isReferencedByActiveProcess matches exact/child/space/token paths without sibling prefix false positives", () => {
  const active = [
    "/srv/example/My Work/openrig/rsi/deploys/rel-1",
    "node --cwd=/srv/example/.openrig/rsi/deploys/rel-2/bin/server.js",
    "/srv/example/work/openrig/.workspaces/verify-qa/qa-home-12/sub",
  ];
  assert.equal(isReferencedByActiveProcess("/srv/example/My Work/openrig/rsi/deploys/rel-1", active), true);
  assert.equal(isReferencedByActiveProcess("/srv/example/.openrig/rsi/deploys/rel-2", active), true);
  assert.equal(isReferencedByActiveProcess("/srv/example/work/openrig/.workspaces/verify-qa/qa-home-12", active), true);
  // Sibling prefix must NOT falsely match.
  assert.equal(isReferencedByActiveProcess("/srv/example/My Work/openrig/rsi/deploys/rel", active), false);
  assert.equal(isReferencedByActiveProcess("/srv/example/work/openrig/.workspaces/verify-qa/qa-home-1", active), false);
});

test("classifyDeployEntries keeps live installed deploy, its rollback target, newest N, recent entries, symlinks, verdicts, and active paths (N3)", () => {
  const entries = [
    {
      name: "release-542a1-host",
      path: "/r/release-542a1-host",
      mtimeMs: OLD_10D - 5000, // older than newest 2, MUST STILL BE KEPT as live install
      sizeBytes: 100,
      isDir: true,
      isSymlink: false,
      targetCommit: "542a1e4e2b0adaff85dd3bbe1ab20c7bbb57005a",
      rollbackPaths: ["/r/release-9c06f-host/openrig-cli-0.6.10.tgz"],
    },
    {
      name: "release-9c06f-host",
      path: "/r/release-9c06f-host",
      mtimeMs: OLD_10D - 6000, // older than newest 2, MUST STILL BE KEPT as live rollback target
      sizeBytes: 100,
      isDir: true,
      isSymlink: false,
    },
    { name: "d-pointed", path: "/r/d-pointed", mtimeMs: OLD_10D - 7000, sizeBytes: 100, isDir: true, isSymlink: false },
    { name: "d-newest", path: "/r/d-newest", mtimeMs: OLD_10D + 3000, sizeBytes: 100, isDir: true, isSymlink: false },
    { name: "d-second", path: "/r/d-second", mtimeMs: OLD_10D + 2000, sizeBytes: 100, isDir: true, isSymlink: false },
    { name: "d-recent", path: "/r/d-recent", mtimeMs: RECENT_6H, sizeBytes: 100, isDir: true, isSymlink: false },
    { name: "d-old-prune", path: "/r/d-old-prune", mtimeMs: OLD_36H, sizeBytes: 250, isDir: true, isSymlink: false },
    { name: "d-active", path: "/r/d-active", mtimeMs: OLD_10D, sizeBytes: 300, isDir: true, isSymlink: false },
    { name: "current", path: "/r/current", mtimeMs: OLD_10D, sizeBytes: 10, isDir: false, isSymlink: true },
    { name: "receipt.json", path: "/r/receipt.json", mtimeMs: OLD_10D, sizeBytes: 50, isDir: false, isSymlink: false },
  ];
  const { candidates, kept } = classifyDeployEntries(entries, {
    category: "rsi-deploys",
    keepCount: 2,
    minAgeMs: 24 * HOUR_MS,
    nowMs: NOW,
    activePaths: ["/r/d-active/bin/daemon"],
    liveInstallCommit: "542a1e4e",
    protectedDeployNames: ["d-pointed"],
    protectedDeployPaths: [],
  });
  assert.deepEqual(candidates.map((c) => c.name), ["d-newest", "d-second"]);
  assert.ok(kept.some((k) => k.name === "release-542a1-host" && k.reason === "live-install-deploy"));
  assert.ok(kept.some((k) => k.name === "release-9c06f-host" && k.reason === "live-install-rollback"));
  assert.ok(kept.some((k) => k.name === "d-pointed" && k.reason === "live-install-deploy"));
  assert.ok(kept.some((k) => k.name === "d-recent" && k.reason === "keep-newest-2"));
  assert.ok(kept.some((k) => k.name === "d-old-prune" && k.reason === "keep-newest-2"));
  assert.ok(kept.some((k) => k.name === "d-active" && k.reason === "in-use-by-process"));
  assert.ok(kept.some((k) => k.name === "current" && k.reason === "symlink-never-touched"));
  assert.ok(kept.some((k) => k.name === "receipt.json" && k.reason === "protected-verdict-file"));
});

test("classifyRuntimeSeatDirs protects long-named sanitized Codex seats and ANY seat name present in rig ps regardless of current runtime (F3 + xdez 12-07)", () => {
  const longAgySession = "build-impl@jims-team-other-runtime";
  const longAgyDir = sanitizeSessionForPath(longAgySession);
  const codexEntries = [
    { name: "exec-cos@jims-t-16e442b0", path: "/cx/exec-cos@jims-t-16e442b0", mtimeMs: OLD_10D, sizeBytes: 500, isDir: true, isSymlink: false },
    { name: "short@rig", path: "/cx/short@rig", mtimeMs: OLD_10D, sizeBytes: 500, isDir: true, isSymlink: false },
    { name: longAgyDir, path: `/cx/${longAgyDir}`, mtimeMs: OLD_10D, sizeBytes: 500, isDir: true, isSymlink: false },
    { name: "verify-sec@openrig", path: "/cx/verify-sec@openrig", mtimeMs: OLD_10D, sizeBytes: 500, isDir: true, isSymlink: false },
    { name: "retired-codex@rig", path: "/cx/retired-codex@rig", mtimeMs: OLD_10D, sizeBytes: 700, isDir: true, isSymlink: false },
  ];
  const codexRes = classifyRuntimeSeatDirs(codexEntries, {
    category: "codex-seats",
    runtimeName: "codex",
    liveSeats: [
      { session: "exec-cos@jims-team-eztrack", runtime: "codex" },
      { session: "short@rig", runtime: "codex" },
      { session: longAgySession, runtime: "agy" },
      { session: "verify-sec@openrig", runtime: "claude-code" },
    ],
    minAgeMs: 7 * DAY_MS,
    nowMs: NOW,
    activePaths: [],
  });
  assert.deepEqual(codexRes.candidates.map((c) => c.name), ["retired-codex@rig"]);
  assert.ok(codexRes.kept.some((k) => k.name === "exec-cos@jims-t-16e442b0" && k.reason === "live-codex-seat"));
  assert.ok(codexRes.kept.some((k) => k.name === "short@rig" && k.reason === "live-codex-seat"));
  assert.ok(codexRes.kept.some((k) => k.name === longAgyDir && k.reason === "live-seat-other-runtime"));
  assert.ok(codexRes.kept.some((k) => k.name === "verify-sec@openrig" && k.reason === "live-seat-other-runtime"));

  const piEntries = [
    { name: "qual-pi@pi-qual", path: "/pi/qual-pi@pi-qual", mtimeMs: OLD_10D, sizeBytes: 500, isDir: true, isSymlink: false },
    { name: "verify-ops@openrig", path: "/pi/verify-ops@openrig", mtimeMs: OLD_10D, sizeBytes: 600, isDir: true, isSymlink: false },
    { name: "verify-sec@openrig", path: "/pi/verify-sec@openrig", mtimeMs: OLD_10D, sizeBytes: 650, isDir: true, isSymlink: false },
    { name: "verify-qa3@openrig", path: "/pi/verify-qa3@openrig", mtimeMs: OLD_10D, sizeBytes: 700, isDir: true, isSymlink: false },
    { name: "recent@openrig", path: "/pi/recent@openrig", mtimeMs: RECENT_2D, sizeBytes: 800, isDir: true, isSymlink: false },
  ];
  const piRes = classifyRuntimeSeatDirs(piEntries, {
    category: "pi-state",
    runtimeName: "pi",
    liveSeats: [
      { session: "qual-pi@pi-qual", runtime: "pi" },
      { session: "verify-ops@openrig", runtime: "claude-code" },
      { session: "verify-sec@openrig", runtime: "claude-code" },
    ],
    minAgeMs: 7 * DAY_MS,
    nowMs: NOW,
    activePaths: [],
  });
  // Fix 2: seats present in rig ps (verify-ops@openrig, verify-sec@openrig) MUST NOT be touched even though runtime is claude-code.
  assert.deepEqual(piRes.candidates.map((c) => c.name), ["verify-qa3@openrig"]);
  assert.ok(piRes.kept.some((k) => k.name === "qual-pi@pi-qual" && k.reason === "live-pi-seat"));
  assert.ok(piRes.kept.some((k) => k.name === "verify-ops@openrig" && k.reason === "live-seat-other-runtime"));
  assert.ok(piRes.kept.some((k) => k.name === "verify-sec@openrig" && k.reason === "live-seat-other-runtime"));
  assert.ok(piRes.kept.some((k) => k.name === "recent@openrig" && k.reason === "within-age-window"));
});

test("classifyWorkspaceEntries preserves infra, live non-bulk, nested verdicts, and nested symlinks (X9)", () => {
  const seats = [
    { name: ".beads", path: "/ws/.beads", isDir: true, isSymlink: false, mtimeMs: OLD_10D, sizeBytes: 100, children: [] },
    { name: "heavy-run", path: "/ws/heavy-run", isDir: true, isSymlink: false, mtimeMs: OLD_10D, sizeBytes: 100, children: [] },
    {
      name: "verify-qa", // live seat
      path: "/ws/verify-qa",
      isDir: true,
      isSymlink: false,
      mtimeMs: OLD_10D,
      sizeBytes: 1000,
      children: [
        { name: ".claude", path: "/ws/verify-qa/.claude", isDir: true, isSymlink: false, mtimeMs: OLD_10D, sizeBytes: 50, containsProtectedVerdicts: false },
        { name: "notes.txt", path: "/ws/verify-qa/notes.txt", isDir: false, isSymlink: false, mtimeMs: OLD_10D, sizeBytes: 10, containsProtectedVerdicts: false },
        { name: "qa-home-old", path: "/ws/verify-qa/qa-home-old", isDir: true, isSymlink: false, mtimeMs: OLD_10D, sizeBytes: 500, containsProtectedVerdicts: false },
        {
          name: "evidence",
          path: "/ws/verify-qa/evidence",
          isDir: true,
          isSymlink: false,
          mtimeMs: OLD_10D,
          sizeBytes: 440,
          containsProtectedVerdicts: true,
          children: [
            { name: "verdict.md", path: "/ws/verify-qa/evidence/verdict.md", isDir: false, isSymlink: false, mtimeMs: OLD_10D, sizeBytes: 40, containsProtectedVerdicts: true },
            { name: "ext-link", path: "/ws/verify-qa/evidence/ext-link", isDir: false, isSymlink: true, mtimeMs: OLD_10D, sizeBytes: 10, containsProtectedVerdicts: false },
            { name: "private-home", path: "/ws/verify-qa/evidence/private-home", isDir: true, isSymlink: false, mtimeMs: OLD_10D, sizeBytes: 400, containsProtectedVerdicts: false },
          ],
        },
      ],
    },
    {
      name: "verify-qa3", // retired seat
      path: "/ws/verify-qa3",
      isDir: true,
      isSymlink: false,
      mtimeMs: OLD_10D,
      sizeBytes: 900,
      children: [
        { name: "CLAUDE.md", path: "/ws/verify-qa3/CLAUDE.md", isDir: false, isSymlink: false, mtimeMs: OLD_10D, sizeBytes: 10, containsProtectedVerdicts: true },
        { name: "deep-unscanned", path: "/ws/verify-qa3/deep-unscanned", isDir: true, isSymlink: false, mtimeMs: OLD_10D, sizeBytes: 100, containsProtectedVerdicts: true },
        { name: "run.log", path: "/ws/verify-qa3/run.log", isDir: false, isSymlink: false, mtimeMs: OLD_10D, sizeBytes: 790, containsProtectedVerdicts: false },
      ],
    },
  ];
  const { candidates, kept } = classifyWorkspaceEntries(seats, {
    liveSeatBareNames: ["verify-qa"],
    minAgeMs: 7 * DAY_MS,
    nowMs: NOW,
    activePaths: [],
  });
  assert.deepEqual(candidates.map((c) => c.path), [
    "/ws/verify-qa/evidence/private-home",
    "/ws/verify-qa/qa-home-old",
    "/ws/verify-qa3/run.log",
  ]);
  assert.ok(kept.some((k) => k.name === ".beads" && k.reason === "protected-workspace-infra"));
  assert.ok(kept.some((k) => k.name === "heavy-run" && k.reason === "protected-workspace-infra"));
  assert.ok(kept.some((k) => k.name === ".claude" && k.reason === "live-seat-non-bulk"));
  assert.ok(kept.some((k) => k.name === "verdict.md" && k.reason === "protected-verdict-file"));
  assert.ok(kept.some((k) => k.name === "ext-link" && k.reason === "symlink-never-touched"));
  assert.ok(kept.some((k) => k.name === "CLAUDE.md" && k.reason === "protected-verdict-file"));
  assert.ok(kept.some((k) => k.name === "deep-unscanned" && k.reason === "contains-protected-verdicts"));
});

test("classifyGateEntries preserves newest N gates and nested .json/.md verdicts", () => {
  const entries = [
    { name: "b200", path: "/g/b200", mtimeMs: OLD_10D + 5000, sizeBytes: 100, isDir: true, isSymlink: false, containsProtectedVerdicts: false },
    { name: "b199", path: "/g/b199", mtimeMs: OLD_10D, sizeBytes: 200, isDir: true, isSymlink: false, containsProtectedVerdicts: false },
    {
      name: "agents-old-home",
      path: "/g/agents-old-home",
      mtimeMs: OLD_10D - 1000,
      sizeBytes: 300,
      isDir: true,
      isSymlink: false,
      containsProtectedVerdicts: true,
      children: [
        { name: "receipt.json", path: "/g/agents-old-home/receipt.json", mtimeMs: OLD_10D - 1000, sizeBytes: 10, isDir: false, isSymlink: false, containsProtectedVerdicts: true },
        { name: "npm-cache", path: "/g/agents-old-home/npm-cache", mtimeMs: OLD_10D - 1000, sizeBytes: 290, isDir: true, isSymlink: false, containsProtectedVerdicts: false },
      ],
    },
  ];
  const { candidates, kept } = classifyGateEntries(entries, {
    keepGates: 1,
    minAgeMs: 7 * DAY_MS,
    nowMs: NOW,
    activePaths: [],
  });
  assert.deepEqual(candidates.map((c) => c.path), ["/g/b199", "/g/agents-old-home/npm-cache"]);
  assert.ok(kept.some((k) => k.name === "b200" && k.reason === "keep-newest-1"));
  assert.ok(kept.some((k) => k.name === "receipt.json" && k.reason === "protected-verdict-file"));
});

test("buildRetentionPlan fails closed when liveSeats, activePaths, or scanRefusals fail", () => {
  const emptySnap = { rsiDeploys: [], handover: [], codexSeats: [], piState: [], workspaceSeats: [], cosGates: [] };
  const opts = parseRunOptions(["--openrig-home", "/tmp/x"], {}, "/srv/u");
  const p1 = buildRetentionPlan({ snapshot: emptySnap, options: opts, liveSeats: null, activePaths: [], nowMs: NOW });
  assert.equal(p1.refused, true);
  assert.equal(p1.candidates.length, 0);
  assert.match(formatHumanPlan(p1, { apply: false }), /REFUSED/);

  const p2 = buildRetentionPlan({ snapshot: emptySnap, options: opts, liveSeats: [], activePaths: null, nowMs: NOW });
  assert.equal(p2.refused, true);
  assert.equal(executeRetentionPlan(p2, { apply: true, trashPath: () => { throw new Error("must not run"); } }).exitCode, EXIT_REFUSED);

  const p3 = buildRetentionPlan({ snapshot: emptySnap, options: opts, liveSeats: [], activePaths: [], scanRefusals: ["symlink component refused"], nowMs: NOW });
  assert.equal(p3.refused, true);
});

test("executeRetentionPlan skips trashing in dry-run and returns EXIT_ERROR on partial trash failure", () => {
  const plan = {
    refused: false,
    refusals: [],
    candidates: [
      { path: "/a", category: "rsi-deploys", sizeBytes: 10, ageDays: 10 },
      { path: "/b", category: "rsi-deploys", sizeBytes: 20, ageDays: 12 },
    ],
    kept: [],
    totalBytes: 30,
    byCategory: { "rsi-deploys": { count: 2, bytes: 30 } },
  };
  let called = 0;
  const dry = executeRetentionPlan(plan, { apply: false, trashPath: () => { called += 1; } });
  assert.equal(dry.exitCode, EXIT_OK);
  assert.equal(called, 0);

  const partial = executeRetentionPlan(plan, {
    apply: true,
    trashPath: (c) => {
      if (c.path === "/a") throw new Error("EACCES");
    },
  });
  assert.equal(partial.exitCode, EXIT_ERROR);
  assert.equal(partial.results.length, 2);
  const [firstResult, secondResult] = partial.results;
  assert.ok(firstResult && secondResult);
  assert.equal(firstResult.ok, false);
  assert.equal(secondResult.ok, true);
  assert.match(formatHumanPlan(plan, { apply: true, results: partial.results }), /1\/2 trashed, 1 failed/);

  // Human output truncates to top 40 largest by default and shows all with verbose: true.
  const manyCandidates = Array.from({ length: 45 }, (_, idx) => ({
    path: `/item-${String(idx).padStart(2, "0")}`,
    category: "rsi-deploys",
    sizeBytes: (idx + 1) * 1024,
    ageDays: 10,
  }));
  const largePlan = { ...plan, candidates: manyCandidates, totalBytes: 45 * 1024 };
  const compact = formatHumanPlan(largePlan, { apply: false, verbose: false });
  assert.match(compact, /\.\.\. and 5 smaller candidate\(s\)/);
  assert.match(compact, /\/item-44/);
  assert.doesNotMatch(compact, /\/item-00/);
  const full = formatHumanPlan(largePlan, { apply: false, verbose: true });
  assert.doesNotMatch(full, /smaller candidate/);
  assert.match(full, /\/item-00/);
});

test("verifyNoSymlinkEscape refuses symlink root, intermediate symlink, symlink leaf, and outside target while allowing literal ..x", () => {
  const base = mkdtempSync(join(tmpdir(), "xdez-symlink-"));
  try {
    const root = join(base, "root");
    const outside = join(base, "outside");
    mkdirSync(join(root, "real"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    touchWithAge(join(root, "real", "ok.log"), "ok", OLD_10D);
    touchWithAge(join(root, "real", "..x"), "literal-dotdot-prefix", OLD_10D);
    touchWithAge(join(outside, "secret.txt"), "secret", OLD_10D);
    symlinkSync(outside, join(root, "link-dir"));
    symlinkSync(join(outside, "secret.txt"), join(root, "real", "link-leaf"));
    symlinkSync(root, join(base, "link-root"));

    assert.equal(verifyNoSymlinkEscape(root, join(root, "real", "ok.log")), join(root, "real", "ok.log"));
    assert.equal(verifyNoSymlinkEscape(root, join(root, "real", "..x")), join(root, "real", "..x"));
    assert.throws(() => verifyNoSymlinkEscape(root, outside), /escapes root/);
    assert.throws(() => verifyNoSymlinkEscape(root, root), /escapes root/);
    assert.throws(() => verifyNoSymlinkEscape(join(base, "link-root"), join(base, "link-root", "real", "ok.log")), /root is a symlink/);
    assert.throws(() => verifyNoSymlinkEscape(root, join(root, "link-dir", "secret.txt")), /symlink component refused/);
    assert.throws(() => verifyNoSymlinkEscape(root, join(root, "real", "link-leaf")), /symlink component refused/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("F1: symlinked intermediate folders (rsi, state, exec-cos) refuse fail-closed and move zero outside files", () => {
  const base = mkdtempSync(join(tmpdir(), "xdez-f1-"));
  try {
    const orHome = join(base, "oh");
    const wsDir = join(base, "ws");
    const trashDir = join(base, "trash");
    const outRsi = join(base, "out-rsi");
    const outState = join(base, "out-state");
    const outCos = join(base, "out-cos");

    mkdirSync(orHome, { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(join(outRsi, "deploys", "old-d1"), { recursive: true });
    mkdirSync(join(outRsi, "deploys", "old-d2"), { recursive: true });
    mkdirSync(join(outState, "pi", "old-pi@rig"), { recursive: true });
    mkdirSync(join(outCos, "gates", "g1"), { recursive: true });
    touchWithAge(join(outRsi, "deploys", "old-d1", "a.bin"), "x", OLD_10D);
    touchWithAge(join(outRsi, "deploys", "old-d2", "b.bin"), "x", OLD_10D);
    touchWithAge(join(outState, "pi", "old-pi@rig", "s.db"), "x", OLD_10D);
    touchWithAge(join(outCos, "gates", "g1", "gate.log"), "x", OLD_10D);
    setDirMtime(join(outRsi, "deploys", "old-d1"), OLD_10D);
    setDirMtime(join(outRsi, "deploys", "old-d2"), OLD_10D);
    setDirMtime(join(outState, "pi", "old-pi@rig"), OLD_10D);
    setDirMtime(join(outCos, "gates", "g1"), OLD_10D);

    symlinkSync(outRsi, join(orHome, "rsi"));
    symlinkSync(outState, join(orHome, "state"));
    symlinkSync(outCos, join(wsDir, "exec-cos"));

    /** @type {string[]} */
    const logs = [];
    const rc = main(
      ["--openrig-home", orHome, "--workspaces-dir", wsDir, "--keep-deploys", "1", "--keep-gates", "0", "--trash-dir", trashDir, "--apply", "--json"],
      {
        nowMs: NOW,
        readLiveSeats: () => [{ session: "exec-cos@openrig", runtime: "claude-code" }],
        readActivePaths: () => [],
        readLiveDeployInfo: () => ({ liveInstallCommit: null, protectedDeployNames: [], protectedDeployPaths: [] }),
        log: (s) => logs.push(s),
        logErr: () => {},
      },
    );
    assert.equal(rc, EXIT_REFUSED);
    const payload = parseJsonPlan(logs.join("\n"));
    assert.equal(payload.refused, true);
    assert.equal(payload.candidates.length, 0);
    assert.ok(payload.refusals.some((r) => r.includes("rsi")));
    assert.ok(payload.refusals.some((r) => r.includes("state")));
    assert.ok(payload.refusals.some((r) => r.includes("exec-cos")));

    // Zero outside files touched.
    assert.equal(existsSync(join(outRsi, "deploys", "old-d1", "a.bin")), true);
    assert.equal(existsSync(join(outState, "pi", "old-pi@rig", "s.db")), true);
    assert.equal(existsSync(join(outCos, "gates", "g1", "gate.log")), true);
    assert.equal(existsSync(trashDir), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("Y3: symlinked named roots (--openrig-home and --workspaces-dir) refuse fail-closed and move zero files", () => {
  const base = mkdtempSync(join(tmpdir(), "xdez-y3-"));
  try {
    const realOh = join(base, "real-oh");
    const realWs = join(base, "real-ws");
    const linkOh = join(base, "link-oh");
    const linkWs = join(base, "link-ws");
    const trashDir = join(base, "trash");

    mkdirSync(join(realOh, "rsi", "deploys", "old-d1"), { recursive: true });
    mkdirSync(join(realOh, "rsi", "deploys", "old-d2"), { recursive: true });
    mkdirSync(join(realWs, "retired", "bulk"), { recursive: true });
    touchWithAge(join(realOh, "rsi", "deploys", "old-d1", "a.bin"), "x", OLD_10D);
    touchWithAge(join(realOh, "rsi", "deploys", "old-d2", "b.bin"), "x", OLD_10D);
    touchWithAge(join(realWs, "retired", "bulk", "c.log"), "x", OLD_10D);
    setDirMtime(join(realOh, "rsi", "deploys", "old-d1"), OLD_10D);
    setDirMtime(join(realOh, "rsi", "deploys", "old-d2"), OLD_10D);
    setDirMtime(join(realWs, "retired", "bulk"), OLD_10D);
    symlinkSync(realOh, linkOh);
    symlinkSync(realWs, linkWs);

    /** @type {string[]} */
    const logs = [];
    const rc = main(
      ["--openrig-home", linkOh, "--workspaces-dir", linkWs, "--keep-deploys", "1", "--trash-dir", trashDir, "--apply", "--json"],
      {
        nowMs: NOW,
        readLiveSeats: () => [{ session: "exec-cos@openrig", runtime: "claude-code" }],
        readActivePaths: () => [],
        readLiveDeployInfo: () => ({ liveInstallCommit: "542a1e4e", liveDeployError: null, protectedDeployNames: [], protectedDeployPaths: [] }),
        log: (s) => logs.push(s),
        logErr: () => {},
      },
    );
    assert.equal(rc, EXIT_REFUSED);
    const payload = parseJsonPlan(logs.join("\n"));
    assert.equal(payload.refused, true);
    assert.equal(payload.candidates.length, 0);
    assert.ok(payload.refusals.some((r) => r.includes("named root is a symlink") && r.includes("link-oh")));
    assert.ok(payload.refusals.some((r) => r.includes("named root is a symlink") && r.includes("link-ws")));
    assert.equal(existsSync(join(realOh, "rsi", "deploys", "old-d1", "a.bin")), true);
    assert.equal(existsSync(join(realWs, "retired", "bulk", "c.log")), true);
    assert.equal(existsSync(trashDir), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("Y5: readProcActivePaths fails closed on unreadable dumpable own-uid fd list while skipping non-dumpable root-owned fd dirs", () => {
  const eacces = () => Object.assign(new Error("EACCES"), { code: "EACCES" });

  // Case 1: dumpable own-uid process (procUid=1000, fdDirUid=1000) whose fd dir throws EACCES -> MUST fail closed (null).
  const resDumpable = readProcActivePaths({
    procDir: "/proc",
    myUid: 1000,
    myPid: 1,
    fsOps: {
      readdirSync: (p) => {
        if (p === "/proc/self/fd") return ["0"];
        if (p === "/proc") return ["4242"];
        if (p === "/proc/4242/fd") throw eacces();
        return [];
      },
      lstatSync: () => ({ uid: 1000 }),
      readlinkSync: () => "/srv/app",
      readFileSync: () => "node server.js",
    },
  });
  assert.equal(resDumpable, null, "unreadable dumpable own-uid /proc/<pid>/fd must fail closed (null)");

  // Case 2: non-dumpable own-uid process (procUid=1000, fdDirUid=0, e.g. sshd/ssh-agent) skipped, while normal pid's open fd is collected.
  const resMixed = readProcActivePaths({
    procDir: "/proc",
    myUid: 1000,
    myPid: 1,
    fsOps: {
      readdirSync: (p) => {
        if (p === "/proc/self/fd") return ["0"];
        if (p === "/proc") return ["4243", "4244"];
        if (p === "/proc/4243/fd") throw eacces();
        if (p === "/proc/4244/fd") return ["3"];
        return [];
      },
      lstatSync: (p) => ({ uid: p === "/proc/4243/fd" ? 0 : 1000 }),
      readlinkSync: (p) => (p === "/proc/4244/fd/3" ? "/srv/held/open.log (deleted)" : "/"),
      readFileSync: () => "sleep 100",
    },
  });
  assert.ok(Array.isArray(resMixed));
  assert.ok(resMixed.includes("/srv/held/open.log"));

  // Case 3: unreadable /proc/self/fd -> fails closed (null).
  const resSelf = readProcActivePaths({
    procDir: "/proc",
    myUid: 1000,
    myPid: 1,
    fsOps: {
      readdirSync: () => { throw eacces(); },
      lstatSync: () => ({ uid: 1000 }),
      readlinkSync: () => "/",
      readFileSync: () => "",
    },
  });
  assert.equal(resSelf, null);
});

test("R5 & Y10: live deploy unknown or unreadable release-record fails closed (exit 3), and record target protects non-hex folder names", () => {
  const base = mkdtempSync(join(tmpdir(), "xdez-r5-y10-"));
  try {
    const orHome = join(base, "oh");
    const trashDir = join(base, "trash");
    // Deploy folders have NO hex commit tokens in their names (Y10 pin): only release-record.json identifies d2 as live and d3 as rollback.
    /** @type {[name: string, mtime: number, rec: Record<string, unknown>][]} */
    const deployRecords = [
      ["d1", OLD_10D - 3000, { target: "1111111111111111111111111111111111111111" }],
      ["d2", OLD_10D - 2000, {
        target: "d10fdb4df0000000000000000000000000000000",
        steps: { before_install: { rollback: { cliBackup: { path: join(orHome, "rsi", "deploys", "d3", "cli.tgz") } } } },
      }],
      ["d3", OLD_10D - 1000, { target: "2222222222222222222222222222222222222222" }],
      ["d4", OLD_10D, { target: "3333333333333333333333333333333333333333" }],
    ];
    for (const [name, mtime, rec] of deployRecords) {
      const p = join(orHome, "rsi", "deploys", name);
      mkdirSync(p, { recursive: true });
      touchWithAge(join(p, "cli.tgz"), "pkg", mtime);
      touchWithAge(join(p, "release-record.json"), JSON.stringify(rec), mtime);
      setDirMtime(p, mtime);
    }

    const baseDeps = {
      nowMs: NOW,
      readLiveSeats: () => [{ session: "exec-cos@openrig", runtime: "claude-code" }],
      readActivePaths: () => [],
    };

    // R5a: when live deploy is unknown (e.g. rig --version unavailable), BOTH dry-run and --apply fail closed (exit 3) and say why.
    const unknownDeploy = () => ({
      liveInstallCommit: null,
      liveDeployError: "live deploy unknown: rig --version unavailable (ENOENT)",
      protectedDeployNames: [],
      protectedDeployPaths: [],
    });
    /** @type {string[]} */
    const dryHuman = [];
    const dryRc = main(
      ["--openrig-home", orHome, "--keep-deploys", "1"],
      { ...baseDeps, readLiveDeployInfo: unknownDeploy, log: (s) => dryHuman.push(s), logErr: () => {} },
    );
    assert.equal(dryRc, EXIT_REFUSED);
    assert.match(dryHuman.join("\n"), /REFUSED/);
    assert.match(dryHuman.join("\n"), /live deploy unknown.*rig --version unavailable/);

    /** @type {string[]} */
    const applyJson = [];
    const applyRc = main(
      ["--openrig-home", orHome, "--keep-deploys", "1", "--trash-dir", trashDir, "--apply", "--json"],
      { ...baseDeps, readLiveDeployInfo: unknownDeploy, log: (s) => applyJson.push(s), logErr: () => {} },
    );
    assert.equal(applyRc, EXIT_REFUSED);
    const applyPayload = parseJsonPlan(applyJson.join("\n"));
    assert.equal(applyPayload.refused, true);
    assert.equal(applyPayload.candidates.length, 0);
    assert.equal(existsSync(join(orHome, "rsi", "deploys", "d1")), true);
    assert.equal(existsSync(join(orHome, "rsi", "deploys", "d2")), true);
    assert.equal(existsSync(join(orHome, "rsi", "deploys", "d3")), true);
    assert.equal(existsSync(trashDir), false);

    // Y10 + Fix 1: with liveInstallCommit known, d2 (by release-record.json target, NO hex in name) + d3 (rollback) + d4 (newest 1) are KEPT;
    // inside d1, release-record.json is preserved and ONLY non-receipt bulk (cli.tgz) is listed!
    /** @type {string[]} */
    const okJson = [];
    const okRc = main(
      ["--openrig-home", orHome, "--keep-deploys", "1", "--json"],
      {
        ...baseDeps,
        readLiveDeployInfo: () => ({ liveInstallCommit: "d10fdb4d", liveDeployError: null, protectedDeployNames: [], protectedDeployPaths: [] }),
        log: (s) => okJson.push(s),
        logErr: () => {},
      },
    );
    assert.equal(okRc, EXIT_OK);
    const okPayload = parseJsonPlan(okJson.join("\n"));
    assert.deepEqual(okPayload.candidates.map((c) => c.path), [join(orHome, "rsi", "deploys", "d1", "cli.tgz")]);

    // R5b: corrupt / unreadable release-record.json refuses fail-closed (exit 3) on both dry-run and --apply.
    touchWithAge(join(orHome, "rsi", "deploys", "d2", "release-record.json"), "{broken-json", OLD_10D);
    /** @type {string[]} */
    const corruptJson = [];
    const corruptRc = main(
      ["--openrig-home", orHome, "--keep-deploys", "1", "--trash-dir", trashDir, "--apply", "--json"],
      {
        ...baseDeps,
        readLiveDeployInfo: () => ({ liveInstallCommit: "d10fdb4d", liveDeployError: null, protectedDeployNames: [], protectedDeployPaths: [] }),
        log: (s) => corruptJson.push(s),
        logErr: () => {},
      },
    );
    assert.equal(corruptRc, EXIT_REFUSED);
    const corruptPayload = parseJsonPlan(corruptJson.join("\n"));
    assert.equal(corruptPayload.refused, true);
    assert.equal(corruptPayload.candidates.length, 0);
    assert.ok(corruptPayload.refusals.some((r) => r.includes("release-record.json")));
    assert.equal(existsSync(join(orHome, "rsi", "deploys", "d1")), true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("R8: known live commit with no pointer matching 0 rsi/deploys entries refuses fail-closed (rsi/deploys only, not handover)", () => {
  const base = mkdtempSync(join(tmpdir(), "xdez-r8-"));
  try {
    const orHome = join(base, "oh");
    const trashDir = join(base, "trash");
    // R8 fixture: rel-e, rel-d, rel-c, rel-b with no release-record.json and no hex token in names.
    for (const [idx, name] of ["rel-b", "rel-c", "rel-d", "rel-e"].entries()) {
      const p = join(orHome, "rsi", "deploys", name);
      mkdirSync(p, { recursive: true });
      const mtime = OLD_10D + idx * 1000;
      touchWithAge(join(p, "cli.tgz"), "pkg", mtime);
      setDirMtime(p, mtime);
    }

    const deps = {
      nowMs: NOW,
      readLiveSeats: () => [{ session: "exec-cos@openrig", runtime: "claude-code" }],
      readActivePaths: () => [],
      readLiveDeployInfo: () => ({
        liveInstallCommit: "542a1e4e",
        liveDeployError: null,
        protectedDeployNames: [],
        protectedDeployPaths: [],
      }),
    };

    // Dry-run explicitly reports the unmatched live deploy and refuses (exit 3, 0 candidates).
    /** @type {string[]} */
    const dryHuman = [];
    const dryRc = main(["--openrig-home", orHome, "--keep-deploys", "1"], { ...deps, log: (s) => dryHuman.push(s), logErr: () => {} });
    assert.equal(dryRc, EXIT_REFUSED);
    assert.match(dryHuman.join("\n"), /REFUSED/);
    assert.match(dryHuman.join("\n"), /live deploy unmatched.*542a1e4e.*rsi\/deploys/);

    // --apply refuses (exit 3, 0 candidates, nothing moved, no trash dir).
    /** @type {string[]} */
    const applyJson = [];
    const applyRc = main(
      ["--openrig-home", orHome, "--keep-deploys", "1", "--trash-dir", trashDir, "--apply", "--json"],
      { ...deps, log: (s) => applyJson.push(s), logErr: () => {} },
    );
    assert.equal(applyRc, EXIT_REFUSED);
    const applyPayload = parseJsonPlan(applyJson.join("\n"));
    assert.equal(applyPayload.refused, true);
    assert.equal(applyPayload.candidates.length, 0);
    for (const name of ["rel-b", "rel-c", "rel-d", "rel-e"]) {
      assert.equal(existsSync(join(orHome, "rsi", "deploys", name)), true);
    }
    assert.equal(existsSync(trashDir), false);

    // Control: applies to rsi/deploys only, NOT handover (handover-only non-hex entries still succeed).
    const hoHome = join(base, "ho-only");
    for (const [idx, name] of ["rel-b", "rel-c", "rel-d", "rel-e"].entries()) {
      const p = join(hoHome, "handover", name);
      mkdirSync(p, { recursive: true });
      const mtime = OLD_10D + idx * 1000;
      touchWithAge(join(p, "cli.tgz"), "pkg", mtime);
      setDirMtime(p, mtime);
    }
    /** @type {string[]} */
    const hoJson = [];
    const hoRc = main(["--openrig-home", hoHome, "--keep-deploys", "1", "--json"], { ...deps, log: (s) => hoJson.push(s), logErr: () => {} });
    assert.equal(hoRc, EXIT_OK);
    const hoPayload = parseJsonPlan(hoJson.join("\n"));
    assert.equal(hoPayload.refused, false);
    assert.equal(hoPayload.candidates.length, 3);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("F2: a file held open only by descriptor (not cwd or argv) is protected by readActiveProcessPathsFromHost", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "xdez-f2-")));
  /** @type {import("node:child_process").ChildProcess | null} */
  let child = null;
  try {
    const orHome = join(base, "oh");
    const wsDir = join(base, "ws");
    const trashDir = join(base, "trash");
    const heldDir = join(wsDir, "retired-seat", "held");
    const freeDir = join(wsDir, "retired-seat", "free");
    mkdirSync(orHome, { recursive: true });
    mkdirSync(heldDir, { recursive: true });
    mkdirSync(freeDir, { recursive: true });

    const heldFile = join(heldDir, "held.log");
    touchWithAge(heldFile, "in-use-log", OLD_10D);
    touchWithAge(join(freeDir, "free.log"), "free-log", OLD_10D);
    setDirMtime(heldDir, OLD_10D);
    setDirMtime(freeDir, OLD_10D);

    // Spawn a child with cwd `/` and NO path in argv — it receives the file path on stdin and holds it open via fd.
    const holderScript = [
      'import { openSync } from "node:fs";',
      'let buf = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (c) => { buf += c; });',
      'process.stdin.on("end", () => {',
      '  const fd = openSync(buf.trim(), "r");',
      '  process.stdout.write("READY:" + fd + "\\n");',
      '  setInterval(() => {}, 10000);',
      '});',
    ].join("\n");

    const spawned = spawn(process.execPath, ["--input-type=module", "-e", holderScript], {
      cwd: "/",
      stdio: ["pipe", "pipe", "pipe"],
    });
    child = spawned;
    /** @type {Promise<void>} */
    const ready = new Promise((res, rej) => {
      let out = "";
      spawned.stdout.setEncoding("utf8");
      spawned.stdout.on("data", (chunk) => {
        out += String(chunk);
        if (out.includes("READY:")) res();
      });
      spawned.on("exit", (code) => rej(new Error(`holder exited early: ${code}`)));
    });
    spawned.stdin.end(`${heldFile}\n`);
    await ready;

    // Real host active-process inspection must see the open fd and protect `heldDir` while moving `freeDir`.
    const activePaths = readActiveProcessPathsFromHost();
    assert.ok(Array.isArray(activePaths), "readActiveProcessPathsFromHost returned null");
    assert.equal(isReferencedByActiveProcess(heldDir, activePaths), true, "open-fd dir must be detected as active");
    assert.equal(isReferencedByActiveProcess(freeDir, activePaths), false);

    const rc = main(
      ["--openrig-home", orHome, "--workspaces-dir", wsDir, "--trash-dir", trashDir, "--apply", "--json"],
      {
        nowMs: NOW,
        readLiveSeats: () => [{ session: "exec-cos@openrig", runtime: "claude-code" }],
        readActivePaths: readActiveProcessPathsFromHost,
        readLiveDeployInfo: () => ({ liveInstallCommit: null, protectedDeployNames: [], protectedDeployPaths: [] }),
        log: () => {},
        logErr: () => {},
      },
    );
    assert.equal(rc, EXIT_OK);
    assert.equal(existsSync(heldFile), true, "file held open by fd must NEVER be moved");
    assert.equal(existsSync(freeDir), false, "unreferenced expired sibling should be moved to trash");
  } finally {
    if (child && !child.killed) child.kill("SIGKILL");
    rmSync(base, { recursive: true, force: true });
  }
});

test("end-to-end main() dry-run vs --apply --trash-dir preserves verdicts, live deploy + rollback, long Codex seats, nested symlinks, and avoids collisions", () => {
  const base = mkdtempSync(join(tmpdir(), "xdez-e2e-"));
  try {
    const orHome = join(base, "openrig");
    const wsDir = join(base, "workspaces");
    const trashDir = join(base, "trash");
    const outsideTarget = join(base, "outside-secret.json");
    touchWithAge(outsideTarget, "{\"secret\":true}", OLD_10D);

    // RSI deploys: 4 dirs; keep-deploys=1.
    // d-live (oldest!) is the live install commit (542a1e4e) and points rollback to d-rb;
    // d3 is newest 1; only d1 should be pruned!
    /** @type {[name: string, mtime: number, rec: Record<string, unknown> | null][]} */
    const deploySpecs = [
      ["release-9c06f-host", OLD_10D - 2000, null],
      ["release-542a1-host", OLD_10D - 1000, {
        target: "542a1e4e2b0adaff85dd3bbe1ab20c7bbb57005a",
        steps: { before_install: { rollback: { cliBackup: { path: join(orHome, "rsi", "deploys", "release-9c06f-host", "bundle.tgz") } } } },
      }],
      ["d1", OLD_10D, null],
      ["d3", OLD_10D + 2000, null],
    ];
    for (const [name, mtime, rec] of deploySpecs) {
      const p = join(orHome, "rsi", "deploys", name);
      mkdirSync(p, { recursive: true });
      touchWithAge(join(p, "bundle.bin"), "x".repeat(64), mtime);
      if (rec) touchWithAge(join(p, "release-record.json"), JSON.stringify(rec), mtime);
      setDirMtime(p, mtime);
    }

    // Long-named live Codex seat (F3) vs retired Codex seat vs live/retired Pi seats.
    /** @type {[sub: string, seat: string, mtime: number][]} */
    const runtimeSeatSpecs = [
      ["codex-seats", "exec-cos@jims-t-16e442b0", OLD_10D],
      ["codex-seats", "build-impl5@openrig", OLD_10D],
      ["state/pi", "verify-qa3@openrig", OLD_10D],
      ["state/pi", "qual-pi@pi-qual", OLD_10D],
    ];
    for (const [sub, seat, mtime] of runtimeSeatSpecs) {
      const p = join(orHome, sub, seat);
      mkdirSync(p, { recursive: true });
      touchWithAge(join(p, "state.db"), "db", mtime);
      setDirMtime(p, mtime);
    }

    // Two different seats with identical subdir basename `private-home` (tests collision-safe relPath trashing)
    // alongside `.md`/`.json` verdicts and a nested symlink (X9) that MUST survive.
    for (const seat of ["verify-qa3", "verify-qa2"]) {
      const ev = join(wsDir, seat, "pd8o-evidence");
      const ph = join(ev, "private-home");
      mkdirSync(ph, { recursive: true });
      touchWithAge(join(ph, "cache.bin"), "cache-bytes", OLD_10D);
      setDirMtime(ph, OLD_10D);
      touchWithAge(join(ev, "ddd-report.json"), "{\"ok\":true}", OLD_10D);
      touchWithAge(join(ev, "verdict.md"), "# PASS", OLD_10D);
      symlinkSync(outsideTarget, join(ev, "ext-link.log"));
      setDirMtime(ev, OLD_10D);
      setDirMtime(join(wsDir, seat), OLD_10D);
    }
    // Live seat non-bulk file must survive.
    touchWithAge(join(wsDir, "verify-qa2", "notes.txt"), "keep me", OLD_10D);
    // Infrastructure dir must survive.
    mkdirSync(join(wsDir, ".beads"), { recursive: true });
    touchWithAge(join(wsDir, ".beads", "issues.jsonl"), "{}", OLD_10D);

    const liveSeats = [
      { session: "exec-cos@jims-team-eztrack", runtime: "codex" },
      { session: "qual-pi@pi-qual", runtime: "pi" },
      { session: "verify-qa2@openrig", runtime: "agy" },
    ];
    const commonDeps = {
      nowMs: NOW,
      readLiveSeats: () => liveSeats,
      readActivePaths: () => [],
      readLiveDeployInfo: () => ({ liveInstallCommit: "542a1e4e", protectedDeployNames: [], protectedDeployPaths: [] }),
    };

    // 1. Dry-run default touches NOTHING and reports candidates in JSON.
    /** @type {string[]} */
    const dryLogs = [];
    const dryExit = main(
      ["--openrig-home", orHome, "--workspaces-dir", wsDir, "--keep-deploys", "1", "--json"],
      { ...commonDeps, log: (s) => dryLogs.push(s), logErr: () => {} },
    );
    assert.equal(dryExit, EXIT_OK);
    const dryPayload = parseJsonPlan(dryLogs.join("\n"));
    assert.equal(dryPayload.apply, false);
    assert.equal(dryPayload.refused, false);
    assert.equal(dryPayload.candidates.some((c) => c.path.endsWith(".md") || c.path.endsWith(".json")), false);
    assert.equal(dryPayload.candidates.some((c) => c.path.includes("ext-link.log")), false);
    assert.equal(dryPayload.candidates.some((c) => c.path.includes("exec-cos@jims-t-16e442b0")), false);
    assert.equal(dryPayload.candidates.some((c) => c.path.includes("release-542a1-host")), false);
    assert.equal(dryPayload.candidates.some((c) => c.path.includes("release-9c06f-host")), false);
    assert.equal(existsSync(join(orHome, "rsi", "deploys", "d1")), true);
    assert.equal(existsSync(join(wsDir, "verify-qa3", "pd8o-evidence", "private-home")), true);

    // 2. Fail-closed when live-seat lookup returns null.
    const refusedExit = main(
      ["--openrig-home", orHome, "--workspaces-dir", wsDir, "--keep-deploys", "1", "--trash-dir", trashDir, "--apply"],
      { ...commonDeps, readLiveSeats: () => null, log: () => {}, logErr: () => {} },
    );
    assert.equal(refusedExit, EXIT_REFUSED);
    assert.equal(existsSync(join(orHome, "rsi", "deploys", "d1")), true);

    // 3. Usage error exits EXIT_USAGE (including empty --live-seats N2).
    assert.equal(main(["--unknown-flag"], { ...commonDeps, log: () => {}, logErr: () => {} }), EXIT_USAGE);
    assert.equal(main(["--openrig-home", orHome, "--live-seats", "", "--apply"], { ...commonDeps, log: () => {}, logErr: () => {} }), EXIT_USAGE);

    // 4. --apply --trash-dir moves ONLY predicted candidates without collision and preserves all protected paths.
    /** @type {string[]} */
    const applyLogs = [];
    const applyExit = main(
      ["--openrig-home", orHome, "--workspaces-dir", wsDir, "--keep-deploys", "1", "--trash-dir", trashDir, "--apply", "--json"],
      { ...commonDeps, log: (s) => applyLogs.push(s), logErr: () => {} },
    );
    assert.equal(applyExit, EXIT_OK);
    const applyPayload = parseJsonPlan(applyLogs.join("\n"));
    assert.equal(applyPayload.apply, true);
    assert.ok(applyPayload.results);
    assert.ok(applyPayload.results.every((r) => r.ok));

    // Kept: newest deploy, live deploy + rollback target, long-named live Codex seat, live Pi seat, live non-bulk, infra, verdicts, nested symlinks.
    assert.equal(existsSync(join(orHome, "rsi", "deploys", "d3")), true);
    assert.equal(existsSync(join(orHome, "rsi", "deploys", "release-542a1-host")), true);
    assert.equal(existsSync(join(orHome, "rsi", "deploys", "release-9c06f-host")), true);
    assert.equal(existsSync(join(orHome, "codex-seats", "exec-cos@jims-t-16e442b0")), true);
    assert.equal(existsSync(join(orHome, "state", "pi", "qual-pi@pi-qual")), true);
    assert.equal(existsSync(join(wsDir, "verify-qa2", "notes.txt")), true);
    assert.equal(existsSync(join(wsDir, ".beads", "issues.jsonl")), true);
    assert.equal(existsSync(join(wsDir, "verify-qa3", "pd8o-evidence", "ddd-report.json")), true);
    assert.equal(existsSync(join(wsDir, "verify-qa3", "pd8o-evidence", "verdict.md")), true);
    assert.equal(existsSync(join(wsDir, "verify-qa3", "pd8o-evidence", "ext-link.log")), true);
    assert.equal(existsSync(join(wsDir, "verify-qa2", "pd8o-evidence", "ddd-report.json")), true);
    assert.equal(existsSync(join(wsDir, "verify-qa2", "pd8o-evidence", "verdict.md")), true);
    assert.equal(existsSync(outsideTarget), true);

    // Trashed & recoverable under trashDir (including BOTH same-basename private-home dirs!).
    assert.equal(existsSync(join(orHome, "rsi", "deploys", "d1")), false);
    assert.equal(existsSync(join(orHome, "codex-seats", "build-impl5@openrig")), false);
    assert.equal(existsSync(join(orHome, "state", "pi", "verify-qa3@openrig")), false);
    assert.equal(existsSync(join(wsDir, "verify-qa3", "pd8o-evidence", "private-home")), false);
    assert.equal(existsSync(join(wsDir, "verify-qa2", "pd8o-evidence", "private-home")), false);

    const stamp = new Date(NOW).toISOString().replace(/[:.]/g, "-");
    assert.equal(
      readFileSync(join(trashDir, stamp, "retired-seat-workspaces", "verify-qa3", "pd8o-evidence", "private-home", "cache.bin"), "utf8"),
      "cache-bytes",
    );
    assert.equal(
      readFileSync(join(trashDir, stamp, "live-seat-bulk-evidence", "verify-qa2", "pd8o-evidence", "private-home", "cache.bin"), "utf8"),
      "cache-bytes",
    );

    // 5. Refuse when trash adapter factory throws (e.g. host lacks gio and no --trash-dir).
    const noTrashExit = main(
      ["--openrig-home", orHome, "--apply"],
      { ...commonDeps, trashAdapterFactory: () => { throw new Error("no gio"); }, log: () => {}, logErr: () => {} },
    );
    assert.equal(noTrashExit, EXIT_REFUSED);
    assert.equal(formatBytes(2048), "2.0 KiB");
    assert.equal(formatBytes(5 * 1024 ** 2), "5.0 MiB");
    assert.equal(formatBytes(3 * 1024 ** 3), "3.00 GiB");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("d70j Item 1: missing, dangling, or malformed deploy pointers fail closed (exit 3, 0 moved) while valid pointer succeeds", () => {
  // Pure domain checks: missing pointer name/path refuses even when liveInstallCommit matches another entry.
  const baseSnap = {
    rsiDeploys: [
      {
        name: "d-live",
        path: "/or/rsi/deploys/d-live",
        mtimeMs: OLD_10D,
        sizeBytes: 100,
        isDir: true,
        isSymlink: false,
        targetCommit: "542a1e4e2b0adaff85dd3bbe1ab20c7bbb57005a",
      },
      { name: "d-old", path: "/or/rsi/deploys/d-old", mtimeMs: OLD_10D - 1000, sizeBytes: 100, isDir: true, isSymlink: false },
    ],
    handover: [],
    codexSeats: [],
    piState: [],
    workspaceSeats: [],
    cosGates: [],
  };
  const opts = parseRunOptions(["--openrig-home", "/or", "--keep-deploys", "1"], {}, "/srv/example-user");
  const missingByName = buildRetentionPlan({
    snapshot: baseSnap,
    options: opts,
    liveSeats: [],
    activePaths: [],
    liveDeployInfo: {
      liveInstallCommit: "542a1e4e",
      liveDeployError: null,
      protectedDeployNames: ["missing-deploy"],
      protectedDeployPaths: [],
    },
    nowMs: NOW,
  });
  assert.equal(missingByName.refused, true);
  assert.equal(missingByName.candidates.length, 0);
  assert.ok(missingByName.refusals.some((r) => r.includes("missing-deploy")));

  const missingByPath = buildRetentionPlan({
    snapshot: baseSnap,
    options: opts,
    liveSeats: [],
    activePaths: [],
    liveDeployInfo: {
      liveInstallCommit: null,
      liveDeployError: null,
      protectedDeployNames: [],
      protectedDeployPaths: ["/or/rsi/deploys/missing-path"],
    },
    nowMs: NOW,
  });
  assert.equal(missingByPath.refused, true);
  assert.equal(missingByPath.candidates.length, 0);
  assert.ok(missingByPath.refusals.some((r) => r.includes("missing-path")));

  // A handover pointer pointing to a valid handover entry must NOT bypass R8 for unmatched rsi/deploys.
  const handoverOnlyPtr = buildRetentionPlan({
    snapshot: {
      ...baseSnap,
      rsiDeploys: [
        { name: "rel-a", path: "/or/rsi/deploys/rel-a", mtimeMs: OLD_10D, sizeBytes: 100, isDir: true, isSymlink: false },
        { name: "rel-b", path: "/or/rsi/deploys/rel-b", mtimeMs: OLD_10D - 1000, sizeBytes: 100, isDir: true, isSymlink: false },
      ],
      handover: [
        { name: "ho-live", path: "/or/handover/ho-live", mtimeMs: OLD_10D, sizeBytes: 100, isDir: true, isSymlink: false },
      ],
    },
    options: opts,
    liveSeats: [],
    activePaths: [],
    liveDeployInfo: {
      liveInstallCommit: "542a1e4e",
      liveDeployError: null,
      protectedDeployNames: ["ho-live"],
      protectedDeployPaths: ["/or/handover/ho-live"],
    },
    nowMs: NOW,
  });
  assert.equal(handoverOnlyPtr.refused, true);
  assert.equal(handoverOnlyPtr.candidates.length, 0);
  assert.ok(handoverOnlyPtr.refusals.some((r) => r.includes("live deploy unmatched")));

  // Fixture-filesystem end-to-end checks through real readLiveDeployInfoFromHost (via main() with injected rig version).
  /** @type {[label: string, writePointer: (oh: string) => void][]} */
  const cases = [
    ["rsi/current.txt missing target", (oh) => writeFileSync(join(oh, "rsi", "current.txt"), "does-not-exist\n")],
    ["rsi/current.json missing target", (oh) => writeFileSync(join(oh, "rsi", "current.json"), JSON.stringify({ deploy: "does-not-exist" }))],
    ["rsi/current.json malformed", (oh) => writeFileSync(join(oh, "rsi", "current.json"), "{broken-json")],
    ["rsi/deploys/current dangling symlink", (oh) => symlinkSync("does-not-exist", join(oh, "rsi", "deploys", "current"))],
    ["handover/current dangling symlink", (oh) => symlinkSync("does-not-exist", join(oh, "handover", "current"))],
  ];

  for (const [label, writePointer] of cases) {
    const base = mkdtempSync(join(tmpdir(), "d70j-ptr-"));
    try {
      const orHome = join(base, "oh");
      const trashDir = join(base, "trash");
      mkdirSync(join(orHome, "rsi", "deploys", "d-live"), { recursive: true });
      mkdirSync(join(orHome, "rsi", "deploys", "d-old"), { recursive: true });
      mkdirSync(join(orHome, "handover", "ho-old"), { recursive: true });
      touchWithAge(
        join(orHome, "rsi", "deploys", "d-live", "release-record.json"),
        JSON.stringify({ target: "542a1e4e2b0adaff85dd3bbe1ab20c7bbb57005a" }),
        OLD_10D,
      );
      touchWithAge(join(orHome, "rsi", "deploys", "d-old", "pkg.tgz"), "old", OLD_10D - 2000);
      touchWithAge(join(orHome, "handover", "ho-old", "pkg.tgz"), "ho", OLD_10D - 2000);
      setDirMtime(join(orHome, "rsi", "deploys", "d-live"), OLD_10D);
      setDirMtime(join(orHome, "rsi", "deploys", "d-old"), OLD_10D - 2000);
      setDirMtime(join(orHome, "handover", "ho-old"), OLD_10D - 2000);
      writePointer(orHome);

      // Adapter-level check: readLiveDeployInfoFromHost itself must record pointerErrors and never emit the missing target path.
      const hostInfo = readLiveDeployInfoFromHost(orHome, { runRigVersion: () => ({ status: 0, stdout: "0.6.10 (542a1e4e)\n" }) });
      assert.ok(hostInfo.pointerErrors.length > 0, `${label}: readLiveDeployInfoFromHost must report pointerErrors`);
      assert.equal(hostInfo.protectedDeployPaths.length, 0, `${label}: missing pointer target must not be emitted in protectedDeployPaths`);

      /** @type {string[]} */
      const applyOut = [];
      const rc = main(
        ["--openrig-home", orHome, "--keep-deploys", "1", "--trash-dir", trashDir, "--apply", "--json"],
        {
          nowMs: NOW,
          readLiveSeats: () => [{ session: "exec-cos@openrig", runtime: "claude-code" }],
          readActivePaths: () => [],
          readLiveDeployInfo: (oh) => readLiveDeployInfoFromHost(oh, { runRigVersion: () => ({ status: 0, stdout: "0.6.10 (542a1e4e)\n" }) }),
          log: (s) => applyOut.push(s),
          logErr: () => {},
        },
      );
      assert.equal(rc, EXIT_REFUSED, `${label}: expected EXIT_REFUSED`);
      const payload = parseJsonPlan(applyOut.join("\n"));
      assert.equal(payload.refused, true, `${label}: expected refused=true`);
      assert.equal(payload.candidates.length, 0, `${label}: expected 0 candidates`);
      assert.ok(payload.refusals.some((r) => /pointer/i.test(r)), `${label}: refusal must name pointer (${payload.refusals.join("; ")})`);
      assert.equal(existsSync(join(orHome, "rsi", "deploys", "d-old")), true, `${label}: must move nothing`);
      assert.equal(existsSync(trashDir), false, `${label}: must not create trashDir`);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }

  // Positive control: valid rsi/current symlink to existing real dir keeps it and prunes older deploys.
  const validBase = mkdtempSync(join(tmpdir(), "d70j-ptr-ok-"));
  try {
    const orHome = join(validBase, "oh");
    const trashDir = join(validBase, "trash");
    /** @type {[name: string, mtime: number][]} */
    const validDeploys = [["d-live", OLD_10D - 5000], ["d-old", OLD_10D - 1000], ["d-new", OLD_10D]];
    for (const [name, mtime] of validDeploys) {
      const p = join(orHome, "rsi", "deploys", name);
      mkdirSync(p, { recursive: true });
      touchWithAge(join(p, "pkg.tgz"), name, mtime);
      setDirMtime(p, mtime);
    }
    symlinkSync(join("deploys", "d-live"), join(orHome, "rsi", "current"));
    /** @type {string[]} */
    const applyOut = [];
    const rc = main(
      ["--openrig-home", orHome, "--keep-deploys", "1", "--trash-dir", trashDir, "--apply", "--json"],
      {
        nowMs: NOW,
        readLiveSeats: () => [{ session: "exec-cos@openrig", runtime: "claude-code" }],
        readActivePaths: () => [],
        readLiveDeployInfo: (oh) => readLiveDeployInfoFromHost(oh, { runRigVersion: () => ({ status: 0, stdout: "0.6.10 (542a1e4e)\n" }) }),
        log: (s) => applyOut.push(s),
        logErr: () => {},
      },
    );
    assert.equal(rc, EXIT_OK);
    const payload = parseJsonPlan(applyOut.join("\n"));
    assert.equal(payload.refused, false);
    assert.deepEqual(payload.candidates.map((c) => c.path), [join(orHome, "rsi", "deploys", "d-old")]);
    assert.equal(existsSync(join(orHome, "rsi", "deploys", "d-live")), true);
    assert.equal(existsSync(join(orHome, "rsi", "deploys", "d-new")), true);
    assert.equal(existsSync(join(orHome, "rsi", "deploys", "d-old")), false);
  } finally {
    rmSync(validBase, { recursive: true, force: true });
  }

  // Scope isolation: handover/current -> handover/shared-name must NOT satisfy rsi/deploys/shared-name live-install match.
  const crossScopeBase = mkdtempSync(join(tmpdir(), "d70j-ptr-scope-"));
  try {
    const orHome = join(crossScopeBase, "oh");
    mkdirSync(join(orHome, "handover", "shared-name"), { recursive: true });
    mkdirSync(join(orHome, "rsi", "deploys", "shared-name"), { recursive: true });
    touchWithAge(join(orHome, "handover", "shared-name", "pkg.tgz"), "ho", OLD_10D);
    touchWithAge(join(orHome, "rsi", "deploys", "shared-name", "pkg.tgz"), "rsi", OLD_10D);
    setDirMtime(join(orHome, "handover", "shared-name"), OLD_10D);
    setDirMtime(join(orHome, "rsi", "deploys", "shared-name"), OLD_10D);
    symlinkSync("shared-name", join(orHome, "handover", "current"));
    /** @type {string[]} */
    const out = [];
    const rc = main(
      ["--openrig-home", orHome, "--keep-deploys", "1", "--json"],
      {
        nowMs: NOW,
        readLiveSeats: () => [{ session: "exec-cos@openrig", runtime: "claude-code" }],
        readActivePaths: () => [],
        readLiveDeployInfo: (oh) => readLiveDeployInfoFromHost(oh, { runRigVersion: () => ({ status: 0, stdout: "0.6.10 (542a1e4e)\n" }) }),
        log: (s) => out.push(s),
        logErr: () => {},
      },
    );
    assert.equal(rc, EXIT_REFUSED);
    const payload = parseJsonPlan(out.join("\n"));
    assert.equal(payload.refused, true);
    assert.ok(payload.refusals.some((r) => r.includes("live deploy unmatched")));
  } finally {
    rmSync(crossScopeBase, { recursive: true, force: true });
  }
});

test("d70j Item 2: short coincidental hex name tokens do not satisfy live-commit match; release record or full 40-char SHA required", () => {
  // Short 5-hex tokens rejected in parsers.
  assert.equal(parseLiveInstallCommit("0.6.10 (542a1)\n"), null);
  assert.equal(extractDeployRecordMeta(JSON.stringify({ target: "542a1" })).targetCommit, null);

  const opts = parseRunOptions(["--openrig-home", "/or", "--keep-deploys", "1"], {}, "/srv/example-user");

  // 1. Coincidental 5-hex AND 8-hex folder name tokens without release-record.json MUST NOT satisfy live-install-deploy -> R8 refuses.
  for (const shortName of ["release-542a1-host", "release-542a1e4e-host"]) {
    const plan = buildRetentionPlan({
      snapshot: {
        rsiDeploys: [
          { name: shortName, path: `/or/rsi/deploys/${shortName}`, mtimeMs: OLD_10D - 5000, sizeBytes: 100, isDir: true, isSymlink: false },
          { name: "d-newest", path: "/or/rsi/deploys/d-newest", mtimeMs: OLD_10D, sizeBytes: 100, isDir: true, isSymlink: false },
        ],
        handover: [],
        codexSeats: [],
        piState: [],
        workspaceSeats: [],
        cosGates: [],
      },
      options: opts,
      liveSeats: [],
      activePaths: [],
      liveDeployInfo: { liveInstallCommit: "542a1e4e", liveDeployError: null, protectedDeployNames: [], protectedDeployPaths: [] },
      nowMs: NOW,
    });
    assert.equal(plan.refused, true, `${shortName}: short hex token must NOT satisfy live-commit match`);
    assert.equal(plan.candidates.length, 0);
  }

  // 2. When a real deploy matches via release-record.json, a coincidental 5-hex folder is NOT kept as live-install-deploy.
  const mixed = classifyDeployEntries(
    [
      { name: "release-542a1-coincidence", path: "/r/release-542a1-coincidence", mtimeMs: OLD_10D - 5000, sizeBytes: 100, isDir: true, isSymlink: false },
      { name: "d-real-live", path: "/r/d-real-live", mtimeMs: OLD_10D - 6000, sizeBytes: 100, isDir: true, isSymlink: false, targetCommit: "542a1e4e2b0adaff85dd3bbe1ab20c7bbb57005a" },
      { name: "d-newest", path: "/r/d-newest", mtimeMs: OLD_10D, sizeBytes: 100, isDir: true, isSymlink: false },
    ],
    {
      category: "rsi-deploys",
      keepCount: 1,
      minAgeMs: 24 * HOUR_MS,
      nowMs: NOW,
      activePaths: [],
      liveInstallCommit: "542a1e4e",
    },
  );
  assert.deepEqual(mixed.candidates.map((c) => c.name), ["release-542a1-coincidence"]);
  assert.ok(mixed.kept.some((k) => k.name === "d-real-live" && k.reason === "live-install-deploy"));

  // 3. Full 40-char SHA in folder name (without release-record.json) DOES match live-install-deploy.
  const fullShaName = "release-542a1e4e2b0adaff85dd3bbe1ab20c7bbb57005a-host";
  const fullShaPlan = buildRetentionPlan({
    snapshot: {
      rsiDeploys: [
        { name: fullShaName, path: `/or/rsi/deploys/${fullShaName}`, mtimeMs: OLD_10D - 5000, sizeBytes: 100, isDir: true, isSymlink: false },
        { name: "d-old", path: "/or/rsi/deploys/d-old", mtimeMs: OLD_10D - 1000, sizeBytes: 100, isDir: true, isSymlink: false },
        { name: "d-newest", path: "/or/rsi/deploys/d-newest", mtimeMs: OLD_10D, sizeBytes: 100, isDir: true, isSymlink: false },
      ],
      handover: [],
      codexSeats: [],
      piState: [],
      workspaceSeats: [],
      cosGates: [],
    },
    options: opts,
    liveSeats: [],
    activePaths: [],
    liveDeployInfo: { liveInstallCommit: "542a1e4e", liveDeployError: null, protectedDeployNames: [], protectedDeployPaths: [] },
    nowMs: NOW,
  });
  assert.equal(fullShaPlan.refused, false);
  assert.ok(fullShaPlan.kept.some((k) => k.name === fullShaName && k.reason === "live-install-deploy"));
  assert.deepEqual(fullShaPlan.candidates.map((c) => c.name), ["d-old"]);

  // 4. Authoritative release-record.json beats a full 40-char SHA in the folder name when targetCommit differs.
  const recordOverridesName = classifyDeployEntries(
    [
      {
        name: fullShaName,
        path: `/r/${fullShaName}`,
        mtimeMs: OLD_10D - 5000,
        sizeBytes: 100,
        isDir: true,
        isSymlink: false,
        targetCommit: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      },
      { name: "d-newest", path: "/r/d-newest", mtimeMs: OLD_10D, sizeBytes: 100, isDir: true, isSymlink: false },
    ],
    {
      category: "rsi-deploys",
      keepCount: 1,
      minAgeMs: 24 * HOUR_MS,
      nowMs: NOW,
      activePaths: [],
      liveInstallCommit: "542a1e4e",
    },
  );
  assert.deepEqual(recordOverridesName.candidates.map((c) => c.name), [fullShaName]);
});

test("xdez 12-07 Fix 1: rsi/deploys and handover keep every .md/.json receipt (release-record.json, report.md, progress.md, SKILL.md) and prune only non-receipt bulk without stealing keep-newest slots on re-run", () => {
  const base = mkdtempSync(join(tmpdir(), "xdez-fix1-receipts-"));
  try {
    const orHome = join(base, "openrig");
    const trashDir = join(base, "trash");

    // Live deploy (kept whole)
    const liveDir = join(orHome, "rsi", "deploys", "rel-live");
    mkdirSync(liveDir, { recursive: true });
    touchWithAge(join(liveDir, "release-record.json"), JSON.stringify({ target: "542a1e4e2b0adaff85dd3bbe1ab20c7bbb57005a" }), OLD_10D - 5000);
    touchWithAge(join(liveDir, "openrig-backup.sqlite"), "live-db", OLD_10D - 5000);
    setDirMtime(liveDir, OLD_10D - 5000);

    // Newest non-live deploy (kept whole by keep-deploys=1)
    const newestDir = join(orHome, "rsi", "deploys", "rel-newest");
    mkdirSync(newestDir, { recursive: true });
    touchWithAge(join(newestDir, "release-record.json"), JSON.stringify({ target: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }), OLD_10D + 2000);
    touchWithAge(join(newestDir, "openrig-backup.sqlite"), "newest-db", OLD_10D + 2000);
    setDirMtime(newestDir, OLD_10D + 2000);

    // Old deploy dir with receipts (.json/.md, nested SKILL.md) AND bulk (.sqlite, .tgz, non-verdict subdir)
    const oldDir = join(orHome, "rsi", "deploys", "rel-old-with-receipts");
    mkdirSync(join(oldDir, "skills", "house-doctrine"), { recursive: true });
    mkdirSync(join(oldDir, "db-backups"), { recursive: true });
    touchWithAge(join(oldDir, "release-record.json"), JSON.stringify({ target: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }), OLD_10D);
    touchWithAge(join(oldDir, "report.md"), "# deploy report\n", OLD_10D);
    touchWithAge(join(oldDir, "progress.md"), "# progress\n", OLD_10D);
    touchWithAge(join(oldDir, "skills", "house-doctrine", "SKILL.md"), "# House Doctrine\n", OLD_10D);
    touchWithAge(join(oldDir, "skills", "house-doctrine", "blob.bin"), "bulk-in-skill", OLD_10D);
    touchWithAge(join(oldDir, "db-backups", "openrig.sqlite"), "x".repeat(4096), OLD_10D);
    touchWithAge(join(oldDir, "openrig-cli-0.6.10.tgz"), "y".repeat(2048), OLD_10D);
    setDirMtime(join(oldDir, "skills", "house-doctrine"), OLD_10D);
    setDirMtime(join(oldDir, "skills"), OLD_10D);
    setDirMtime(join(oldDir, "db-backups"), OLD_10D);
    setDirMtime(oldDir, OLD_10D);

    // Also verify handover dir preserves .md/.json receipts and prunes only bulk.
    const handoverNewest = join(orHome, "handover", "ho-newest");
    mkdirSync(handoverNewest, { recursive: true });
    touchWithAge(join(handoverNewest, "snapshot.sqlite"), "new-ho", OLD_10D + 2000);
    setDirMtime(handoverNewest, OLD_10D + 2000);
    const handoverOld = join(orHome, "handover", "ho-old");
    mkdirSync(handoverOld, { recursive: true });
    touchWithAge(join(handoverOld, "handover-report.md"), "# handover report\n", OLD_10D);
    touchWithAge(join(handoverOld, "snapshot.sqlite"), "old-ho-db", OLD_10D);
    setDirMtime(handoverOld, OLD_10D);

    const commonDeps = {
      nowMs: NOW,
      readLiveSeats: () => [{ session: "exec-cos@openrig", runtime: "claude-code" }],
      readActivePaths: () => [],
      readLiveDeployInfo: () => ({ liveInstallCommit: "542a1e4e", protectedDeployNames: [], protectedDeployPaths: [] }),
    };

    // 1. Dry-run must NOT select rel-old-with-receipts whole or any .md/.json file; MUST select bulk files/dirs inside it.
    /** @type {string[]} */
    const dryLogs = [];
    const dryExit = main(
      ["--openrig-home", orHome, "--keep-deploys", "1", "--json"],
      { ...commonDeps, log: (s) => dryLogs.push(s), logErr: () => {} },
    );
    assert.equal(dryExit, EXIT_OK);
    const dryPayload = parseJsonPlan(dryLogs.join("\n"));
    assert.equal(dryPayload.refused, false);
    const candPaths = dryPayload.candidates.map((c) => c.path).sort();
    assert.equal(candPaths.includes(oldDir), false, "deploy dir holding receipts must NOT be selected whole");
    assert.equal(candPaths.includes(handoverOld), false, "handover dir holding receipts must NOT be selected whole");
    assert.equal(candPaths.some((p) => p.endsWith(".md") || p.endsWith(".json")), false, "no .md/.json may be selected");
    assert.deepEqual(candPaths, [
      join(handoverOld, "snapshot.sqlite"),
      join(oldDir, "db-backups"),
      join(oldDir, "openrig-cli-0.6.10.tgz"),
      join(oldDir, "skills", "house-doctrine", "blob.bin"),
    ]);

    // 2. --apply --trash-dir removes ONLY the bulk and leaves all receipts in place.
    const applyExit = main(
      ["--openrig-home", orHome, "--keep-deploys", "1", "--trash-dir", trashDir, "--apply", "--json"],
      { ...commonDeps, log: () => {}, logErr: () => {} },
    );
    assert.equal(applyExit, EXIT_OK);
    assert.equal(existsSync(join(oldDir, "release-record.json")), true);
    assert.equal(existsSync(join(oldDir, "report.md")), true);
    assert.equal(existsSync(join(oldDir, "progress.md")), true);
    assert.equal(existsSync(join(oldDir, "skills", "house-doctrine", "SKILL.md")), true);
    assert.equal(existsSync(join(handoverOld, "handover-report.md")), true);
    assert.equal(existsSync(join(handoverOld, "snapshot.sqlite")), false);
    assert.equal(existsSync(join(oldDir, "db-backups")), false);
    assert.equal(existsSync(join(oldDir, "openrig-cli-0.6.10.tgz")), false);
    assert.equal(existsSync(join(oldDir, "skills", "house-doctrine", "blob.bin")), false);

    // 3. Re-running dry-run right after --apply (when oldDir's mtime was bumped to NOW by rename):
    // oldDir is now receipt-only and MUST NOT steal the keep-newest-1 rollback slot from rel-newest!
    /** @type {string[]} */
    const rerunLogs = [];
    const rerunExit = main(
      ["--openrig-home", orHome, "--keep-deploys", "1", "--json"],
      { ...commonDeps, nowMs: NOW + 10 * DAY_MS, log: (s) => rerunLogs.push(s), logErr: () => {} },
    );
    assert.equal(rerunExit, EXIT_OK);
    const rerunPayload = parseJsonPlan(rerunLogs.join("\n"));
    assert.deepEqual(rerunPayload.candidates, [], "receipt-only dir must not steal keep-newest slot from rel-newest");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("xdez 12-07 Fix 2 (e2e): never touches state/pi or codex-seats for any seat name present in rig ps regardless of current runtime", () => {
  const base = mkdtempSync(join(tmpdir(), "xdez-fix2-rigps-"));
  try {
    const orHome = join(base, "openrig");
    const trashDir = join(base, "trash");

    /** @type {[sub: string, seat: string][]} */
    const seatDirs = [
      ["state/pi", "verify-sec@openrig"],
      ["state/pi", "verify-ops@openrig"],
      ["state/pi", "verify-qa3@openrig"],
      ["codex-seats", "verify-sec@openrig"],
      ["codex-seats", "retired-absent@openrig"],
    ];
    for (const [sub, seat] of seatDirs) {
      const p = join(orHome, sub, seat);
      mkdirSync(p, { recursive: true });
      touchWithAge(join(p, "history.jsonl"), "state\n", OLD_10D);
      setDirMtime(p, OLD_10D);
    }

    const commonDeps = {
      nowMs: NOW,
      readLiveSeats: () => [
        { session: "verify-sec@openrig", runtime: "claude-code" },
        { session: "verify-ops@openrig", runtime: "claude-code" },
      ],
      readActivePaths: () => [],
      readLiveDeployInfo: () => ({ liveInstallCommit: null, protectedDeployNames: [], protectedDeployPaths: [] }),
    };

    /** @type {string[]} */
    const dryLogs = [];
    const dryExit = main(
      ["--openrig-home", orHome, "--json"],
      { ...commonDeps, log: (s) => dryLogs.push(s), logErr: () => {} },
    );
    assert.equal(dryExit, EXIT_OK);
    const dryPayload = parseJsonPlan(dryLogs.join("\n"));
    const candPaths = dryPayload.candidates.map((c) => c.path).sort();
    assert.deepEqual(candPaths, [
      join(orHome, "codex-seats", "retired-absent@openrig"),
      join(orHome, "state", "pi", "verify-qa3@openrig"),
    ]);

    const applyExit = main(
      ["--openrig-home", orHome, "--trash-dir", trashDir, "--apply", "--json"],
      { ...commonDeps, log: () => {}, logErr: () => {} },
    );
    assert.equal(applyExit, EXIT_OK);
    assert.equal(existsSync(join(orHome, "state", "pi", "verify-sec@openrig")), true);
    assert.equal(existsSync(join(orHome, "state", "pi", "verify-ops@openrig")), true);
    assert.equal(existsSync(join(orHome, "codex-seats", "verify-sec@openrig")), true);
    assert.equal(existsSync(join(orHome, "state", "pi", "verify-qa3@openrig")), false);
    assert.equal(existsSync(join(orHome, "codex-seats", "retired-absent@openrig")), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("xdez 12-07 Fix 3: prints retired-by-absence folders in their own section with reason (never hidden by 40-item truncation) and exposes retiredByAbsence in JSON", () => {
  const base = mkdtempSync(join(tmpdir(), "xdez-fix3-absence-"));
  try {
    const orHome = join(base, "openrig");
    const wsDir = join(base, "workspaces");

    const liveDir = join(orHome, "rsi", "deploys", "rel-live");
    mkdirSync(liveDir, { recursive: true });
    touchWithAge(join(liveDir, "release-record.json"), JSON.stringify({ target: "542a1e4e2b0adaff85dd3bbe1ab20c7bbb57005a" }), OLD_10D);
    setDirMtime(liveDir, OLD_10D);
    for (let i = 0; i < 45; i += 1) {
      const d = join(orHome, "rsi", "deploys", `old-deploy-${String(i).padStart(2, "0")}`);
      mkdirSync(d, { recursive: true });
      touchWithAge(join(d, "bulk.bin"), "x".repeat(4096), OLD_10D - i * 1000);
      setDirMtime(d, OLD_10D - i * 1000);
    }

    for (const seat of ["build-ux", "verify-screen"]) {
      const sdir = join(wsDir, seat);
      mkdirSync(sdir, { recursive: true });
      touchWithAge(join(sdir, "run.log"), "small", OLD_10D);
      setDirMtime(sdir, OLD_10D);
    }
    const absentCodex = join(orHome, "codex-seats", "build-impl5@openrig");
    mkdirSync(absentCodex, { recursive: true });
    touchWithAge(join(absentCodex, "state.db"), "cx", OLD_10D);
    setDirMtime(absentCodex, OLD_10D);
    const absentPi = join(orHome, "state", "pi", "verify-qa3@openrig");
    mkdirSync(absentPi, { recursive: true });
    touchWithAge(join(absentPi, "session.jsonl"), "pi", OLD_10D);
    setDirMtime(absentPi, OLD_10D);

    const commonDeps = {
      nowMs: NOW,
      readLiveSeats: () => [{ session: "exec-cos@openrig", runtime: "claude-code" }],
      readActivePaths: () => [],
      readLiveDeployInfo: () => ({ liveInstallCommit: "542a1e4e", protectedDeployNames: [], protectedDeployPaths: [] }),
    };

    /** @type {string[]} */
    const humanLogs = [];
    const humanExit = main(
      ["--openrig-home", orHome, "--workspaces-dir", wsDir, "--keep-deploys", "1"],
      { ...commonDeps, log: (s) => humanLogs.push(s), logErr: () => {} },
    );
    assert.equal(humanExit, EXIT_OK);
    const humanOut = humanLogs.join("\n");
    assert.match(humanOut, /Retired-by-absence folders/i);
    assert.match(humanOut, /judged by absence from `rig ps`/i);
    assert.match(humanOut, /not by a retirement record/i);
    assert.match(humanOut, /absent from rig ps/i);
    assert.match(humanOut, /build-ux/);
    assert.match(humanOut, /verify-screen/);
    assert.match(humanOut, /build-impl5@openrig/);
    assert.match(humanOut, /verify-qa3@openrig/);

    /** @type {string[]} */
    const jsonLogs = [];
    const jsonExit = main(
      ["--openrig-home", orHome, "--workspaces-dir", wsDir, "--keep-deploys", "1", "--json"],
      { ...commonDeps, log: (s) => jsonLogs.push(s), logErr: () => {} },
    );
    assert.equal(jsonExit, EXIT_OK);
    const jsonPayload = parseJsonPlan(jsonLogs.join("\n"));
    assert.ok(Array.isArray(jsonPayload.retiredByAbsence));
    const names = jsonPayload.retiredByAbsence.map((r) => `${r.category}:${r.folderName}`).sort();
    assert.deepEqual(names, [
      "codex-seats:build-impl5@openrig",
      "pi-state:verify-qa3@openrig",
      "retired-seat-workspaces:build-ux",
      "retired-seat-workspaces:verify-screen",
    ]);
    for (const entry of jsonPayload.retiredByAbsence) {
      assert.match(entry.reason, /absent from rig ps/i);
      assert.match(entry.reason, /retirement record/i);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("xdez F1 (V2): unreadable subtree under rsi/deploys keeps candidate fail-closed, reports path+error in own section, and readable control selects only bulk.tgz", () => {
  const base = mkdtempSync(join(tmpdir(), "xdez-f1-v2-deploy-"));
  const lockedPaths = [];
  try {
    const orHome = join(base, "openrig");
    const relLive = join(orHome, "rsi", "deploys", "rel-live");
    const relNew = join(orHome, "rsi", "deploys", "rel-new");
    const relOld = join(orHome, "rsi", "deploys", "rel-old");
    const locked = join(relOld, "locked");

    mkdirSync(relLive, { recursive: true });
    touchWithAge(join(relLive, "release-record.json"), JSON.stringify({ target: "542a1e4e2b0adaff85dd3bbe1ab20c7bbb57005a" }), OLD_10D);
    setDirMtime(relLive, OLD_10D);

    mkdirSync(relNew, { recursive: true });
    touchWithAge(join(relNew, "bulk.tgz"), "new-pkg", OLD_10D);
    setDirMtime(relNew, OLD_10D);

    mkdirSync(locked, { recursive: true });
    touchWithAge(join(locked, "report.md"), "# receipt\n", OLD_10D - 5000);
    touchWithAge(join(relOld, "bulk.tgz"), "old-pkg", OLD_10D - 5000);
    setDirMtime(locked, OLD_10D - 5000);
    setDirMtime(relOld, OLD_10D - 5000);

    chmodSync(locked, 0o000);
    lockedPaths.push(locked);

    const commonDeps = {
      nowMs: NOW,
      readLiveSeats: () => [{ session: "exec-cos@openrig", runtime: "claude-code" }],
      readActivePaths: () => [],
      readLiveDeployInfo: () => ({ liveInstallCommit: "542a1e4e", protectedDeployNames: [], protectedDeployPaths: [] }),
    };

    /** @type {string[]} */
    const jsonLogs = [];
    const jsonRc = main(["--openrig-home", orHome, "--keep-deploys", "1", "--json"], {
      ...commonDeps,
      log: (s) => jsonLogs.push(s),
      logErr: () => {},
    });
    assert.equal(jsonRc, EXIT_OK);
    const payload = parseJsonPlan(jsonLogs.join("\n"));
    assert.deepEqual(payload.candidates, [], "unreadable rel-old must be kept fail-closed and never selected");
    assert.ok(Array.isArray(payload.unreadable) && payload.unreadable.length === 1);
    const firstUnreadable = payload.unreadable[0];
    assert.ok(firstUnreadable);
    assert.equal(firstUnreadable.category, "rsi-deploys");
    assert.equal(firstUnreadable.candidatePath, relOld);
    assert.equal(firstUnreadable.path, locked);
    assert.match(firstUnreadable.error, /EACCES|permission denied/i);

    /** @type {string[]} */
    const humanLogs = [];
    const humanRc = main(["--openrig-home", orHome, "--keep-deploys", "1"], {
      ...commonDeps,
      log: (s) => humanLogs.push(s),
      logErr: () => {},
    });
    assert.equal(humanRc, EXIT_OK);
    const humanOut = humanLogs.join("\n");
    assert.match(humanOut, /Unreadable paths/i);
    assert.ok(humanOut.includes(locked), `human output must include unreadable path ${locked}:\n${humanOut}`);
    assert.match(humanOut, /EACCES|permission denied/i);

    // Readable control: once locked/ is readable, report.md is kept and ONLY bulk.tgz is selected.
    chmodSync(locked, 0o700);
    setDirMtime(locked, OLD_10D - 5000);
    setDirMtime(relOld, OLD_10D - 5000);
    /** @type {string[]} */
    const controlLogs = [];
    const controlRc = main(["--openrig-home", orHome, "--keep-deploys", "1", "--json"], {
      ...commonDeps,
      log: (s) => controlLogs.push(s),
      logErr: () => {},
    });
    assert.equal(controlRc, EXIT_OK);
    const controlPayload = parseJsonPlan(controlLogs.join("\n"));
    assert.deepEqual(controlPayload.candidates.map((c) => c.path), [join(relOld, "bulk.tgz")]);
    assert.deepEqual(controlPayload.unreadable, []);

    // Mode 0400 (read without search/execute): readdirSync succeeds, lstatSync(child) fails with EACCES -> still fails closed!
    chmodSync(locked, 0o400);
    /** @type {string[]} */
    const noExecLogs = [];
    const noExecRc = main(["--openrig-home", orHome, "--keep-deploys", "1", "--json"], {
      ...commonDeps,
      log: (s) => noExecLogs.push(s),
      logErr: () => {},
    });
    assert.equal(noExecRc, EXIT_OK);
    const noExecPayload = parseJsonPlan(noExecLogs.join("\n"));
    assert.deepEqual(noExecPayload.candidates, [], "lstatSync EACCES on mode-0400 dir child must fail closed");
    assert.equal(noExecPayload.unreadable.length, 1);
    const firstNoExecUnreadable = noExecPayload.unreadable[0];
    assert.ok(firstNoExecUnreadable);
    assert.equal(firstNoExecUnreadable.path, join(locked, "report.md"));
    assert.match(firstNoExecUnreadable.error, /EACCES|permission denied/i);

    // Unreadable deploy with newer mtime must NOT steal the keep-deploys=1 slot from rel-new and MUST still report unreadable.
    chmodSync(locked, 0o000);
    setDirMtime(relOld, OLD_10D + 5000);
    /** @type {string[]} */
    const slotLogs = [];
    const slotRc = main(["--openrig-home", orHome, "--keep-deploys", "1", "--json"], {
      ...commonDeps,
      log: (s) => slotLogs.push(s),
      logErr: () => {},
    });
    assert.equal(slotRc, EXIT_OK);
    const slotPayload = parseJsonPlan(slotLogs.join("\n"));
    assert.deepEqual(slotPayload.candidates, [], "unreadable deploy must not steal keep-deploys slot from rel-new");
    assert.equal(slotPayload.unreadable.length, 1);
    const firstSlotUnreadable = slotPayload.unreadable[0];
    assert.ok(firstSlotUnreadable);
    assert.equal(firstSlotUnreadable.path, locked);
  } finally {
    for (const p of lockedPaths) {
      try { chmodSync(p, 0o700); } catch { /* ignore */ }
    }
    rmSync(base, { recursive: true, force: true });
  }
});

test("xdez F1: every other scan using measureNoFollow (handover, codex-seats, state/pi, .workspaces live+retired, exec-cos/gates) fails closed on unreadable subtrees", () => {
  const base = mkdtempSync(join(tmpdir(), "xdez-f1-all-scans-"));
  const lockedPaths = [];
  try {
    const orHome = join(base, "openrig");
    const wsDir = join(base, "workspaces");

    // 1. handover: ho-new (kept by keep-deploys 1) + ho-old (locked/report.md + bulk.tgz)
    const hoNew = join(orHome, "handover", "ho-new");
    const hoOld = join(orHome, "handover", "ho-old");
    const hoLocked = join(hoOld, "locked");
    mkdirSync(hoNew, { recursive: true });
    touchWithAge(join(hoNew, "pkg.tgz"), "new", OLD_10D);
    setDirMtime(hoNew, OLD_10D);
    mkdirSync(hoLocked, { recursive: true });
    touchWithAge(join(hoLocked, "report.md"), "# ho receipt\n", OLD_10D - 5000);
    touchWithAge(join(hoOld, "bulk.tgz"), "old-ho", OLD_10D - 5000);
    setDirMtime(hoLocked, OLD_10D - 5000);
    setDirMtime(hoOld, OLD_10D - 5000);

    // 2. codex-seats: retired-locked@openrig (unreadable subtree) + retired-ok@openrig (readable control)
    const cxLockedSeat = join(orHome, "codex-seats", "retired-locked@openrig");
    const cxLocked = join(cxLockedSeat, "locked");
    mkdirSync(cxLocked, { recursive: true });
    touchWithAge(join(cxLocked, "state.db"), "db", OLD_10D);
    touchWithAge(join(cxLockedSeat, "bulk.bin"), "bulk", OLD_10D);
    setDirMtime(cxLocked, OLD_10D);
    setDirMtime(cxLockedSeat, OLD_10D);
    const cxOkSeat = join(orHome, "codex-seats", "retired-ok@openrig");
    mkdirSync(cxOkSeat, { recursive: true });
    touchWithAge(join(cxOkSeat, "bulk.bin"), "ok", OLD_10D);
    setDirMtime(cxOkSeat, OLD_10D);

    // 3. state/pi: retired-pi-locked@openrig (unreadable subtree)
    const piLockedSeat = join(orHome, "state", "pi", "retired-pi-locked@openrig");
    const piLocked = join(piLockedSeat, "locked");
    mkdirSync(piLocked, { recursive: true });
    touchWithAge(join(piLocked, "session.jsonl"), "s", OLD_10D);
    touchWithAge(join(piLockedSeat, "bulk.bin"), "bulk", OLD_10D);
    setDirMtime(piLocked, OLD_10D);
    setDirMtime(piLockedSeat, OLD_10D);

    // 4. .workspaces live seat bulk subdir: build-impl/tmp-evidence/locked/receipt.json + bulk.bin
    const liveBulk = join(wsDir, "build-impl", "tmp-evidence");
    const liveBulkLocked = join(liveBulk, "locked");
    mkdirSync(liveBulkLocked, { recursive: true });
    touchWithAge(join(liveBulkLocked, "receipt.json"), "{\"ok\":true}", OLD_10D);
    touchWithAge(join(liveBulk, "bulk.bin"), "bulk", OLD_10D);
    setDirMtime(liveBulkLocked, OLD_10D);
    setDirMtime(liveBulk, OLD_10D);

    // 5. .workspaces retired seat subdir: retired-seat/artifacts/locked/summary.md + bulk.bin
    const retiredSub = join(wsDir, "retired-seat", "artifacts");
    const retiredSubLocked = join(retiredSub, "locked");
    mkdirSync(retiredSubLocked, { recursive: true });
    touchWithAge(join(retiredSubLocked, "summary.md"), "# summary\n", OLD_10D);
    touchWithAge(join(retiredSub, "bulk.bin"), "bulk", OLD_10D);
    setDirMtime(retiredSubLocked, OLD_10D);
    setDirMtime(retiredSub, OLD_10D);

    // 6. .workspaces retired seat top-level unreadable dir: retired-seat-locked/
    const retiredSeatLocked = join(wsDir, "retired-seat-locked");
    mkdirSync(retiredSeatLocked, { recursive: true });
    touchWithAge(join(retiredSeatLocked, "verdict.md"), "# v\n", OLD_10D);
    setDirMtime(retiredSeatLocked, OLD_10D);

    // 7. exec-cos/gates: gate-locked (newer mtime, locked/verdict.md + bulk.tgz) + gate-keep (kept by keep-gates 1) + gate-ok (older readable candidate)
    const gateLockedDir = join(wsDir, "exec-cos", "gates", "gate-locked");
    const gateLocked = join(gateLockedDir, "locked");
    mkdirSync(gateLocked, { recursive: true });
    touchWithAge(join(gateLocked, "verdict.md"), "# gate\n", OLD_10D + 5000);
    touchWithAge(join(gateLockedDir, "bulk.tgz"), "gate-bulk", OLD_10D + 5000);
    setDirMtime(gateLocked, OLD_10D + 5000);
    setDirMtime(gateLockedDir, OLD_10D + 5000);
    const gateKeepDir = join(wsDir, "exec-cos", "gates", "gate-keep");
    mkdirSync(gateKeepDir, { recursive: true });
    touchWithAge(join(gateKeepDir, "bulk.tgz"), "keep", OLD_10D);
    setDirMtime(gateKeepDir, OLD_10D);
    const gateOkDir = join(wsDir, "exec-cos", "gates", "gate-ok");
    mkdirSync(gateOkDir, { recursive: true });
    touchWithAge(join(gateOkDir, "bulk.tgz"), "ok", OLD_10D - 5000);
    setDirMtime(gateOkDir, OLD_10D - 5000);

    for (const p of [hoLocked, cxLocked, piLocked, liveBulkLocked, retiredSubLocked, retiredSeatLocked, gateLocked]) {
      chmodSync(p, 0o000);
      lockedPaths.push(p);
    }

    const commonDeps = {
      nowMs: NOW,
      readLiveSeats: () => [
        { session: "exec-cos@openrig", runtime: "claude-code" },
        { session: "build-impl@openrig", runtime: "codex" },
      ],
      readActivePaths: () => [],
      readLiveDeployInfo: () => ({ liveInstallCommit: "542a1e4e", protectedDeployNames: [], protectedDeployPaths: [] }),
    };

    /** @type {string[]} */
    const jsonLogs = [];
    const jsonRc = main(
      ["--openrig-home", orHome, "--workspaces-dir", wsDir, "--keep-deploys", "1", "--keep-gates", "1", "--json"],
      { ...commonDeps, log: (s) => jsonLogs.push(s), logErr: () => {} },
    );
    assert.equal(jsonRc, EXIT_OK);
    const payload = parseJsonPlan(jsonLogs.join("\n"));

    // Only the two readable controls (retired-ok@openrig and gate-ok) are selected; gate-keep retains the keep-gates=1 slot (gate-locked does not steal it), and NONE of the 7 unreadable candidates is selected!
    assert.deepEqual(payload.candidates.map((c) => c.path).sort(), [cxOkSeat, gateOkDir].sort());

    assert.ok(Array.isArray(payload.unreadable));
    const unreadableByPath = new Map(payload.unreadable.map((u) => [u.path, u]));
    assert.equal(unreadableByPath.size, 7, `expected 7 unreadable entries, got ${JSON.stringify(payload.unreadable)}`);
    assert.equal(unreadableByPath.get(hoLocked)?.category, "handover");
    assert.equal(unreadableByPath.get(cxLocked)?.category, "codex-seats");
    assert.equal(unreadableByPath.get(piLocked)?.category, "pi-state");
    assert.equal(unreadableByPath.get(liveBulkLocked)?.category, "live-seat-bulk-evidence");
    assert.equal(unreadableByPath.get(retiredSubLocked)?.category, "retired-seat-workspaces");
    assert.equal(unreadableByPath.get(retiredSeatLocked)?.category, "retired-seat-workspaces");
    assert.equal(unreadableByPath.get(gateLocked)?.category, "cos-gates");
    for (const u of payload.unreadable) {
      assert.match(u.error, /EACCES|permission denied/i);
    }

    /** @type {string[]} */
    const humanLogs = [];
    const humanRc = main(
      ["--openrig-home", orHome, "--workspaces-dir", wsDir, "--keep-deploys", "1", "--keep-gates", "1"],
      { ...commonDeps, log: (s) => humanLogs.push(s), logErr: () => {} },
    );
    assert.equal(humanRc, EXIT_OK);
    const humanOut = humanLogs.join("\n");
    assert.match(humanOut, /Unreadable paths/i);
    for (const p of lockedPaths) {
      assert.ok(humanOut.includes(p), `human output missing unreadable path ${p}:\n${humanOut}`);
    }
  } finally {
    for (const p of lockedPaths) {
      try { chmodSync(p, 0o700); } catch { /* ignore */ }
    }
    rmSync(base, { recursive: true, force: true });
  }
});

test("workspaces-ngbp: state/agy enforces rig-ps protection across all runtimes, retired-by-absence section, unreadable fail-closed, age/process/symlink guards (dry-run only)", () => {
  const base = mkdtempSync(join(tmpdir(), "ngbp-agy-state-"));
  const lockedPaths = [];
  try {
    const orHome = join(base, "openrig");
    const agyRoot = join(orHome, "state", "agy");

    // 1. Live agy seat -> MUST be kept (live-agy-seat); backdate EVERY file AND nested dir!
    const liveAgy = join(agyRoot, "build-impl3@openrig");
    mkdirSync(join(liveAgy, "workspace"), { recursive: true });
    touchWithAge(join(liveAgy, "workspace", "conversation.jsonl"), "live-agy", OLD_10D);
    setDirMtime(join(liveAgy, "workspace"), OLD_10D);
    setDirMtime(liveAgy, OLD_10D);

    // 2. Seat present in rig ps under a DIFFERENT runtime (claude-code / codex) -> MUST be kept (live-seat-other-runtime); backdate EVERY file AND nested dir!
    const liveOtherRuntime = join(agyRoot, "verify-sec@openrig");
    mkdirSync(join(liveOtherRuntime, "daemon"), { recursive: true });
    touchWithAge(join(liveOtherRuntime, "daemon", "status.json"), "{}", OLD_10D);
    setDirMtime(join(liveOtherRuntime, "daemon"), OLD_10D);
    setDirMtime(liveOtherRuntime, OLD_10D);

    // 3. Retired seat referenced by an active process -> MUST be kept (in-use-by-process)
    const activeProcSeat = join(agyRoot, "retired-in-use@openrig");
    mkdirSync(activeProcSeat, { recursive: true });
    touchWithAge(join(activeProcSeat, "conv.db"), "in-use", OLD_10D);
    setDirMtime(activeProcSeat, OLD_10D);

    // 4. Retired seat younger than min-age-days -> MUST be kept (within-age-window)
    const recentSeat = join(agyRoot, "retired-recent@openrig");
    mkdirSync(recentSeat, { recursive: true });
    touchWithAge(join(recentSeat, "conv.db"), "recent", RECENT_2D);
    setDirMtime(recentSeat, RECENT_2D);

    // 5. Symlink inside state/agy -> MUST be kept (symlink-never-touched); backdate BOTH symlink itself (lutimesSync) AND target!
    const outsideDir = join(base, "outside-agy");
    mkdirSync(outsideDir, { recursive: true });
    touchWithAge(join(outsideDir, "secret.txt"), "keep", OLD_10D);
    setDirMtime(outsideDir, OLD_10D);
    const symlinkSeat = join(agyRoot, "retired-link@openrig");
    symlinkSync(outsideDir, symlinkSeat);
    lutimesSync(symlinkSeat, new Date(OLD_10D), new Date(OLD_10D));

    // 6. Unreadable mode-000 subtree under retired agy seat -> MUST be kept fail-closed + reported in Unreadable paths
    const unreadable000Seat = join(agyRoot, "retired-locked-000@openrig");
    const locked000 = join(unreadable000Seat, "locked-dir");
    mkdirSync(locked000, { recursive: true });
    touchWithAge(join(locked000, "conv.json"), "secret", OLD_10D);
    touchWithAge(join(unreadable000Seat, "bulk.bin"), "bulk", OLD_10D);
    setDirMtime(locked000, OLD_10D);
    setDirMtime(unreadable000Seat, OLD_10D);

    // 7. Unreadable mode-0400 subdir (lstatSync EACCES on child) -> MUST be kept fail-closed + reported
    const unreadable0400Seat = join(agyRoot, "retired-locked-0400@openrig");
    const locked0400 = join(unreadable0400Seat, "no-exec");
    mkdirSync(locked0400, { recursive: true });
    touchWithAge(join(locked0400, "conv.json"), "secret", OLD_10D);
    touchWithAge(join(unreadable0400Seat, "bulk.bin"), "bulk", OLD_10D);
    setDirMtime(locked0400, OLD_10D);
    setDirMtime(unreadable0400Seat, OLD_10D);

    // 8. Old retired absent agy seat (healthy/readable) -> MUST be selected as dry-run candidate in retired-by-absence section
    const retiredCandidate = join(agyRoot, "retired-surge9@openrig");
    mkdirSync(join(retiredCandidate, "home"), { recursive: true });
    touchWithAge(join(retiredCandidate, "home", "transcript.jsonl"), "x".repeat(2048), OLD_10D);
    setDirMtime(join(retiredCandidate, "home"), OLD_10D);
    setDirMtime(retiredCandidate, OLD_10D);

    // Non-vacuity fixture invariant: every file, nested directory, and symlink in the old-age fixtures MUST
    // have lstat mtime <= OLD_10D (strictly older than the 7-day window) BEFORE locking subdirs so no guard
    // pin can silently pass via `within-age-window`.
    /** @param {string} rootPath */
    const assertAllOldNoFollow = (rootPath) => {
      const st = lstatSync(rootPath);
      assert.ok(
        st.mtimeMs <= OLD_10D + 1000,
        `fixture entry ${rootPath} has wall-clock mtime (${st.mtimeMs} > ${OLD_10D}); would mask guard via within-age-window`,
      );
      if (!st.isSymbolicLink() && st.isDirectory()) {
        for (const name of readdirSync(rootPath)) {
          assertAllOldNoFollow(join(rootPath, name));
        }
      }
    };
    for (const p of [liveAgy, liveOtherRuntime, activeProcSeat, symlinkSeat, unreadable000Seat, unreadable0400Seat, retiredCandidate]) {
      assertAllOldNoFollow(p);
    }

    chmodSync(locked000, 0o000);
    lockedPaths.push(locked000);
    chmodSync(locked0400, 0o400);
    lockedPaths.push(locked0400);

    const commonDeps = {
      nowMs: NOW,
      readLiveSeats: () => [
        { session: "build-impl3@openrig", runtime: "agy" },
        { session: "verify-sec@openrig", runtime: "claude-code" },
      ],
      readActivePaths: () => [join(activeProcSeat, "conv.db")],
      readLiveDeployInfo: () => ({ liveInstallCommit: null, protectedDeployNames: [], protectedDeployPaths: [] }),
    };

    /** @type {string[]} */
    const jsonLogs = [];
    const jsonRc = main(["--openrig-home", orHome, "--json"], {
      ...commonDeps,
      log: (s) => jsonLogs.push(s),
      logErr: () => {},
    });
    assert.equal(jsonRc, EXIT_OK);
    const payload = parseJsonPlan(jsonLogs.join("\n"));
    assert.equal(payload.apply, false);
    assert.equal(payload.refused, false);
    assert.deepEqual(
      payload.candidates.map((c) => ({ category: c.category, path: c.path })),
      [{ category: "agy-state", path: retiredCandidate }],
    );
    assert.equal(payload.byCategory["agy-state"]?.count, 1);
    assert.equal(payload.retiredByAbsence.length, 1);
    const firstRetired = payload.retiredByAbsence[0];
    assert.ok(firstRetired);
    assert.equal(firstRetired.category, "agy-state");
    assert.equal(firstRetired.folderName, "retired-surge9@openrig");
    assert.equal(firstRetired.folderPath, retiredCandidate);
    assert.match(firstRetired.reason, /absent from rig ps/i);

    const unreadablePaths = new Map(payload.unreadable.map((u) => [u.path, u]));
    assert.equal(unreadablePaths.size, 2, `expected 2 unreadable agy paths, got ${JSON.stringify(payload.unreadable)}`);
    assert.equal(unreadablePaths.get(locked000)?.category, "agy-state");
    assert.equal(unreadablePaths.get(locked000)?.candidatePath, unreadable000Seat);
    assert.equal(unreadablePaths.get(join(locked0400, "conv.json"))?.category, "agy-state");
    assert.equal(unreadablePaths.get(join(locked0400, "conv.json"))?.candidatePath, unreadable0400Seat);
    for (const u of payload.unreadable) {
      assert.match(u.error, /EACCES|permission denied/i);
    }

    /** @type {string[]} */
    const humanLogs = [];
    const humanRc = main(["--openrig-home", orHome], {
      ...commonDeps,
      log: (s) => humanLogs.push(s),
      logErr: () => {},
    });
    assert.equal(humanRc, EXIT_OK);
    const humanOut = humanLogs.join("\n");
    assert.match(humanOut, /DRY-RUN/);
    assert.match(humanOut, /Retired-by-absence folders/i);
    assert.match(humanOut, /\[agy-state\].*retired-surge9@openrig/);
    assert.match(humanOut, /Unreadable paths/i);
    assert.ok(humanOut.includes(locked000), `human output missing ${locked000}:\n${humanOut}`);
    assert.ok(humanOut.includes(join(locked0400, "conv.json")), `human output missing ${join(locked0400, "conv.json")}:\n${humanOut}`);

    // Dry-run never mutates disk: candidate still exists untouched.
    assert.equal(existsSync(join(retiredCandidate, "home", "transcript.jsonl")), true);

    // Guard-reach proof (non-vacuity):
    // (a) With --min-age-days 0, ONLY recentSeat flips to candidate; every other kept seat still stays kept without age.
    /** @type {string[]} */
    const zeroAgeLogs = [];
    assert.equal(
      main(["--openrig-home", orHome, "--min-age-days", "0", "--json"], {
        ...commonDeps,
        log: (s) => zeroAgeLogs.push(s),
        logErr: () => {},
      }),
      EXIT_OK,
    );
    assert.deepEqual(
      parseJsonPlan(zeroAgeLogs.join("\n")).candidates.map((c) => c.path).sort(),
      [recentSeat, retiredCandidate].sort(),
      "--min-age-days 0 must select only retiredCandidate + recentSeat; all other guards must hold without age",
    );

    // (b) Removing each guard input immediately exposes that exact seat as a candidate under the default 7d window,
    // proving each fixture actually reached its guard rather than failing earlier at within-age-window.
    /** @type {string[]} */
    const dropLiveAgyLogs = [];
    assert.equal(
      main(["--openrig-home", orHome, "--json"], {
        ...commonDeps,
        readLiveSeats: () => [{ session: "verify-sec@openrig", runtime: "claude-code" }],
        log: (s) => dropLiveAgyLogs.push(s),
        logErr: () => {},
      }),
      EXIT_OK,
    );
    assert.deepEqual(
      parseJsonPlan(dropLiveAgyLogs.join("\n")).candidates.map((c) => c.path).sort(),
      [liveAgy, retiredCandidate].sort(),
      "liveAgy must flip to candidate as soon as build-impl3@openrig leaves rig ps",
    );

    /** @type {string[]} */
    const dropOtherRuntimeLogs = [];
    assert.equal(
      main(["--openrig-home", orHome, "--json"], {
        ...commonDeps,
        readLiveSeats: () => [{ session: "build-impl3@openrig", runtime: "agy" }],
        log: (s) => dropOtherRuntimeLogs.push(s),
        logErr: () => {},
      }),
      EXIT_OK,
    );
    assert.deepEqual(
      parseJsonPlan(dropOtherRuntimeLogs.join("\n")).candidates.map((c) => c.path).sort(),
      [liveOtherRuntime, retiredCandidate].sort(),
      "liveOtherRuntime must flip to candidate as soon as verify-sec@openrig leaves rig ps",
    );

    /** @type {string[]} */
    const dropActiveProcLogs = [];
    assert.equal(
      main(["--openrig-home", orHome, "--json"], {
        ...commonDeps,
        readActivePaths: () => [],
        log: (s) => dropActiveProcLogs.push(s),
        logErr: () => {},
      }),
      EXIT_OK,
    );
    assert.deepEqual(
      parseJsonPlan(dropActiveProcLogs.join("\n")).candidates.map((c) => c.path).sort(),
      [activeProcSeat, retiredCandidate].sort(),
      "activeProcSeat must flip to candidate as soon as no active process references it",
    );

    // (c) Direct buildRetentionPlan reason pins: verify each kept state/agy entry carries its exact guard reason
    // (never `within-age-window` for any of the guarded entries).
    const directPlan = buildRetentionPlan({
      snapshot: {
        rsiDeploys: [],
        handover: [],
        codexSeats: [],
        piState: [],
        agyState: [
          { name: "build-impl3@openrig", path: liveAgy, rootDir: orHome, relPath: "state/agy/build-impl3@openrig", sizeBytes: 100, mtimeMs: OLD_10D, isDir: true, isSymlink: false, unreadable: [] },
          { name: "verify-sec@openrig", path: liveOtherRuntime, rootDir: orHome, relPath: "state/agy/verify-sec@openrig", sizeBytes: 100, mtimeMs: OLD_10D, isDir: true, isSymlink: false, unreadable: [] },
          { name: "retired-in-use@openrig", path: activeProcSeat, rootDir: orHome, relPath: "state/agy/retired-in-use@openrig", sizeBytes: 100, mtimeMs: OLD_10D, isDir: true, isSymlink: false, unreadable: [] },
          { name: "retired-recent@openrig", path: recentSeat, rootDir: orHome, relPath: "state/agy/retired-recent@openrig", sizeBytes: 100, mtimeMs: RECENT_2D, isDir: true, isSymlink: false, unreadable: [] },
          { name: "retired-link@openrig", path: symlinkSeat, rootDir: orHome, relPath: "state/agy/retired-link@openrig", sizeBytes: 10, mtimeMs: OLD_10D, isDir: false, isSymlink: true, unreadable: [] },
          { name: "retired-locked-000@openrig", path: unreadable000Seat, rootDir: orHome, relPath: "state/agy/retired-locked-000@openrig", sizeBytes: 100, mtimeMs: OLD_10D, isDir: true, isSymlink: false, unreadable: [{ path: locked000, error: "EACCES" }] },
          { name: "retired-surge9@openrig", path: retiredCandidate, rootDir: orHome, relPath: "state/agy/retired-surge9@openrig", sizeBytes: 2048, mtimeMs: OLD_10D, isDir: true, isSymlink: false, unreadable: [] },
        ],
        workspaceSeats: [],
        cosGates: [],
      },
      options: {
        help: false,
        openrigHome: orHome,
        workspacesDir: null,
        keepDeploys: 10,
        deployMinAgeHours: 24,
        minAgeDays: 7,
        gatesMinAgeDays: 7,
        keepGates: 20,
        apply: false,
        json: false,
        verbose: false,
        trashDir: null,
        liveSeatsOverride: null,
      },
      liveSeats: commonDeps.readLiveSeats(),
      activePaths: commonDeps.readActivePaths(),
      liveDeployInfo: commonDeps.readLiveDeployInfo(),
      nowMs: NOW,
    });
    const keptReasons = new Map(directPlan.kept.map((k) => [k.name, k.reason]));
    assert.equal(keptReasons.get("build-impl3@openrig"), "live-agy-seat");
    assert.equal(keptReasons.get("verify-sec@openrig"), "live-seat-other-runtime");
    assert.equal(keptReasons.get("retired-in-use@openrig"), "in-use-by-process");
    assert.equal(keptReasons.get("retired-recent@openrig"), "within-age-window");
    assert.equal(keptReasons.get("retired-link@openrig"), "symlink-never-touched");
    assert.equal(keptReasons.get("retired-locked-000@openrig"), "unreadable-path");
    assert.deepEqual(directPlan.candidates.map((c) => c.name), ["retired-surge9@openrig"]);

    // Symlinked state/agy directory itself must refuse fail-closed (EXIT_REFUSED).
    const symHome = join(base, "sym-home");
    const realAgyTarget = join(base, "real-agy-target");
    mkdirSync(join(symHome, "state"), { recursive: true });
    mkdirSync(join(realAgyTarget, "old@openrig"), { recursive: true });
    touchWithAge(join(realAgyTarget, "old@openrig", "x.log"), "x", OLD_10D);
    setDirMtime(join(realAgyTarget, "old@openrig"), OLD_10D);
    symlinkSync(realAgyTarget, join(symHome, "state", "agy"));

    /** @type {string[]} */
    const symLogs = [];
    const symRc = main(["--openrig-home", symHome, "--json"], {
      ...commonDeps,
      log: (s) => symLogs.push(s),
      logErr: () => {},
    });
    assert.equal(symRc, EXIT_REFUSED);
    const symPayload = parseJsonPlan(symLogs.join("\n"));
    assert.equal(symPayload.refused, true);
    assert.equal(symPayload.candidates.length, 0);
    assert.ok(symPayload.refusals.some((r) => r.includes("agy")));
  } finally {
    for (const p of lockedPaths) {
      try { chmodSync(p, 0o700); } catch { /* ignore */ }
    }
    rmSync(base, { recursive: true, force: true });
  }
});

// workspaces-leig: the section names restated independently of the script (a pin must not import what it pins).
const LEIG_ALL_SECTIONS = [
  "agy-state",
  "codex-seats",
  "cos-gates",
  "handover",
  "live-seat-bulk-evidence",
  "pi-state",
  "retired-seat-workspaces",
  "rsi-deploys",
];

/**
 * Map every path under `root` (no symlink follow) to its type and content hash, for byte-identity checks.
 * @param {string} root
 * @returns {Record<string, string>}
 */
function leigTreeDigest(root) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!existsSync(root)) return out;
  const stack = [root];
  for (let dir = stack.pop(); dir !== undefined; dir = stack.pop()) {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const rel = full.slice(root.length);
      const st = lstatSync(full);
      if (st.isDirectory()) {
        out[rel] = "dir";
        stack.push(full);
      } else {
        out[rel] = `file:${createHash("sha256").update(readFileSync(full)).digest("hex")}`;
      }
    }
  }
  return out;
}

/**
 * One old candidate in every section the plan prints, plus the live deploy and live seat the guards need.
 * @param {string} base
 */
function leigBuildAllSectionsFixture(base) {
  const orHome = join(base, "openrig");
  const wsDir = join(base, "workspaces");
  /**
   * @param {string} dir
   * @param {string} file
   */
  const mkOld = (dir, file) => {
    mkdirSync(dir, { recursive: true });
    touchWithAge(join(dir, file), "bulk-bytes", OLD_10D);
    setDirMtime(dir, OLD_10D);
  };
  // rsi-deploys: live deploy (release record) + newest kept + one old candidate.
  const liveDeploy = join(orHome, "rsi", "deploys", "release-live");
  mkOld(liveDeploy, "bundle.bin");
  touchWithAge(join(liveDeploy, "release-record.json"), JSON.stringify({ target: "542a1e4e2b0adaff85dd3bbe1ab20c7bbb57005a" }), OLD_10D);
  setDirMtime(liveDeploy, OLD_10D);
  mkOld(join(orHome, "rsi", "deploys", "deploy-old"), "bundle.bin");
  mkdirSync(join(orHome, "rsi", "deploys", "deploy-new"), { recursive: true });
  touchWithAge(join(orHome, "rsi", "deploys", "deploy-new", "bundle.bin"), "newest", OLD_10D + 5000);
  setDirMtime(join(orHome, "rsi", "deploys", "deploy-new"), OLD_10D + 5000);
  // handover: newest kept + one old candidate.
  mkOld(join(orHome, "handover", "handover-old"), "payload.tgz");
  mkdirSync(join(orHome, "handover", "handover-new"), { recursive: true });
  touchWithAge(join(orHome, "handover", "handover-new", "payload.tgz"), "newest", OLD_10D + 5000);
  setDirMtime(join(orHome, "handover", "handover-new"), OLD_10D + 5000);
  // codex-seats, pi-state, agy-state: one retired seat each.
  mkOld(join(orHome, "codex-seats", "retired-codex@openrig"), "state.db");
  mkOld(join(orHome, "state", "pi", "retired-pi@openrig"), "state.db");
  mkOld(join(orHome, "state", "agy", "retired-agy@openrig"), "conv.db");
  // live-seat-bulk-evidence: a live seat's evidence dir; retired-seat-workspaces: a retired seat's dir.
  mkOld(join(wsDir, "verify-qa2", "unit-evidence"), "log.bin");
  setDirMtime(join(wsDir, "verify-qa2"), OLD_10D);
  mkOld(join(wsDir, "build-retired9", "scratch"), "log.bin");
  setDirMtime(join(wsDir, "build-retired9"), OLD_10D);
  // cos-gates: one old gate (run with --keep-gates 0).
  mkOld(join(wsDir, "exec-cos", "gates", "gate-old"), "build.bin");
  return { orHome, wsDir };
}

test("workspaces-leig: --apply --sections rsi-deploys,handover trashes only those two sections; every other section stays byte-identical; an unknown section exits 2 with nothing moved", () => {
  const base = mkdtempSync(join(tmpdir(), "leig-sections-"));
  try {
    const { orHome, wsDir } = leigBuildAllSectionsFixture(base);
    const trashDir = join(base, "trash");
    const common = ["--openrig-home", orHome, "--workspaces-dir", wsDir, "--keep-deploys", "1", "--keep-gates", "0", "--json"];
    let readerCalls = 0;
    const deps = {
      nowMs: NOW,
      readLiveSeats: () => { readerCalls += 1; return [{ session: "verify-qa2@openrig", runtime: "claude-code" }]; },
      readActivePaths: () => { readerCalls += 1; return []; },
      readLiveDeployInfo: () => { readerCalls += 1; return { liveInstallCommit: "542a1e4e", protectedDeployNames: [], protectedDeployPaths: [] }; },
    };
    /** @param {readonly string[]} extra */
    const run = (extra) => {
      /** @type {string[]} */
      const logs = [];
      /** @type {string[]} */
      const errs = [];
      const rc = main([...common, ...extra], { ...deps, log: (s) => logs.push(s), logErr: (s) => errs.push(s) });
      return { rc, logs, errs };
    };

    // Positive control: the full dry run has a candidate in every one of the eight sections.
    const all = run([]);
    assert.equal(all.rc, EXIT_OK);
    const allPayload = parseJsonPlan(all.logs.join("\n"));
    assert.deepEqual(Object.keys(allPayload.byCategory).sort(), LEIG_ALL_SECTIONS);
    assert.equal(Object.hasOwn(allPayload, "sections"), false, "no --sections: plan carries no sections key (byte-identical default)");

    const before = { openrig: leigTreeDigest(orHome), workspaces: leigTreeDigest(wsDir) };

    // An unknown (typo) section is refused before anything is read or moved.
    readerCalls = 0;
    const typo = run(["--apply", "--trash-dir", trashDir, "--sections", "rsi-deploy,handover"]);
    assert.equal(typo.rc, EXIT_USAGE);
    assert.equal(typo.logs.length, 0);
    assert.ok(typo.errs.some((e) => e.includes("rsi-deploy")), typo.errs.join("\n"));
    assert.equal(readerCalls, 0);
    assert.equal(existsSync(trashDir), false);
    assert.deepEqual({ openrig: leigTreeDigest(orHome), workspaces: leigTreeDigest(wsDir) }, before);

    // Dry run with the selection lists exactly the rsi-deploys + handover candidates and records the selection.
    const dry = run(["--sections", "rsi-deploys,handover"]);
    assert.equal(dry.rc, EXIT_OK);
    const dryPayload = parseJsonPlan(dry.logs.join("\n"));
    assert.deepEqual(dryPayload.sections, ["rsi-deploys", "handover"]);
    const dryPaths = dryPayload.candidates.map((c) => c.path).sort();
    assert.deepEqual(dryPaths, [
      join(orHome, "handover", "handover-old"),
      join(orHome, "rsi", "deploys", "deploy-old"),
    ]);
    assert.deepEqual({ openrig: leigTreeDigest(orHome), workspaces: leigTreeDigest(wsDir) }, before, "dry run moves nothing");

    // --apply with the same selection moves exactly what the dry run listed, and nothing else.
    const applied = run(["--apply", "--trash-dir", trashDir, "--sections", "rsi-deploys,handover"]);
    assert.equal(applied.rc, EXIT_OK);
    const appliedPayload = parseJsonPlan(applied.logs.join("\n"));
    assert.deepEqual(appliedPayload.sections, ["rsi-deploys", "handover"]);
    assert.ok(appliedPayload.results);
    assert.deepEqual(appliedPayload.results.map((r) => r.path).sort(), dryPaths);
    assert.ok(appliedPayload.results.every((r) => r.ok));
    assert.equal(existsSync(join(orHome, "rsi", "deploys", "deploy-old")), false);
    assert.equal(existsSync(join(orHome, "handover", "handover-old")), false);

    const after = { openrig: leigTreeDigest(orHome), workspaces: leigTreeDigest(wsDir) };
    /**
     * @param {Record<string, string>} digest
     * @param {string} prefix
     */
    const untouched = (digest, prefix) => Object.fromEntries(Object.entries(digest).filter(([k]) => k.startsWith(prefix)));
    for (const prefix of ["/codex-seats", "/state"]) {
      assert.ok(Object.keys(untouched(before.openrig, prefix)).length > 0, `positive control: ${prefix} has content`);
      assert.deepEqual(untouched(after.openrig, prefix), untouched(before.openrig, prefix), `${prefix} byte-identical`);
    }
    assert.deepEqual(after.workspaces, before.workspaces, "live-seat-bulk-evidence, retired-seat-workspaces and cos-gates byte-identical");
    // The kept deploys/handovers are untouched too.
    for (const keptRel of ["/rsi/deploys/release-live", "/rsi/deploys/deploy-new", "/handover/handover-new"]) {
      assert.deepEqual(untouched(after.openrig, keptRel), untouched(before.openrig, keptRel));
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("workspaces-leig: --sections parsing refuses empty, unknown, value-less and workspace-only selections without --workspaces-dir; trims and de-duplicates; absent means no selection", () => {
  const home = { OPENRIG_HOME: "/x/.openrig" };
  assert.equal(Object.hasOwn(parseRunOptions([], home), "sections"), false, "no --sections: no selection key");
  assert.deepEqual(parseRunOptions(["--sections", " handover , rsi-deploys,handover"], home).sections, ["handover", "rsi-deploys"]);
  assert.deepEqual(
    parseRunOptions(["--workspaces-dir", "/w", "--sections", "cos-gates,retired-seat-workspaces,live-seat-bulk-evidence"], home).sections,
    ["cos-gates", "retired-seat-workspaces", "live-seat-bulk-evidence"],
  );
  for (const name of LEIG_ALL_SECTIONS) {
    assert.deepEqual(parseRunOptions(["--workspaces-dir", "/w", "--sections", name], home).sections, [name], `accepts ${name}`);
  }
  assert.throws(() => parseArgs(["--sections", ""], home), /at least one section name/);
  assert.throws(() => parseArgs(["--sections", " , ,"], home), /at least one section name/);
  assert.throws(() => parseArgs(["--sections"], home), /--sections requires a value/);
  assert.throws(() => parseArgs(["--sections", "--apply"], home), /--sections requires a value/);
  assert.throws(() => parseArgs(["--sections", "handover,Handover"], home), /unknown section\(s\) Handover/);
  assert.throws(() => parseArgs(["--sections", "rsi-deploys,cos-gate"], home), /unknown section\(s\) cos-gate/);
  assert.throws(() => parseArgs(["--sections", "handover,cos-gates"], home), /--sections cos-gates requires --workspaces-dir/);
  assert.throws(() => parseArgs(["--sections", "retired-seat-workspaces"], home), /requires --workspaces-dir/);
  assert.throws(() => parseArgs(["--sections", "live-seat-bulk-evidence"], home), /requires --workspaces-dir/);
});

test("workspaces-leig: a selection keeps every guard: live seats of any runtime kept, unreadable kept, refusals still cover unselected sections, human plan names the selection", () => {
  const base = mkdtempSync(join(tmpdir(), "leig-guards-"));
  const lockedPaths = [];
  try {
    const { orHome, wsDir } = leigBuildAllSectionsFixture(base);
    // A live seat (claude-code runtime) with old state in codex-seats, pi and agy must be kept under a selection.
    for (const sub of ["codex-seats", join("state", "pi"), join("state", "agy")]) {
      const p = join(orHome, sub, "verify-sec@openrig");
      mkdirSync(p, { recursive: true });
      touchWithAge(join(p, "state.db"), "live", OLD_10D);
      setDirMtime(p, OLD_10D);
    }
    // An unreadable retired pi seat must be kept and reported.
    const lockedSeat = join(orHome, "state", "pi", "retired-locked@openrig");
    mkdirSync(join(lockedSeat, "inner"), { recursive: true });
    touchWithAge(join(lockedSeat, "inner", "x.db"), "x", OLD_10D);
    chmodSync(join(lockedSeat, "inner"), 0o000);
    lockedPaths.push(join(lockedSeat, "inner"));
    setDirMtime(lockedSeat, OLD_10D);

    const liveSeats = [
      { session: "verify-qa2@openrig", runtime: "claude-code" },
      { session: "verify-sec@openrig", runtime: "claude-code" },
    ];
    const deps = {
      nowMs: NOW,
      readLiveSeats: () => liveSeats,
      readActivePaths: () => [],
      readLiveDeployInfo: () => ({ liveInstallCommit: "542a1e4e", protectedDeployNames: [], protectedDeployPaths: [] }),
    };
    const common = ["--openrig-home", orHome, "--workspaces-dir", wsDir, "--keep-deploys", "1", "--keep-gates", "0"];
    /**
     * @param {readonly string[]} extra
     * @param {Parameters<typeof main>[1]} [overrides]
     */
    const run = (extra, overrides = {}) => {
      /** @type {string[]} */
      const logs = [];
      const rc = main([...common, ...extra], { ...deps, ...overrides, log: (s) => logs.push(s), logErr: () => {} });
      return { rc, out: logs.join("\n") };
    };

    const seatRun = run(["--json", "--sections", "codex-seats,pi-state,agy-state"]);
    assert.equal(seatRun.rc, EXIT_OK);
    const seatPlan = parseJsonPlan(seatRun.out);
    assert.deepEqual(seatPlan.candidates.map((c) => c.path).sort(), [
      join(orHome, "codex-seats", "retired-codex@openrig"),
      join(orHome, "state", "agy", "retired-agy@openrig"),
      join(orHome, "state", "pi", "retired-pi@openrig"),
    ]);
    assert.deepEqual(seatPlan.unreadable.map((u) => u.candidatePath), [lockedSeat]);
    assert.deepEqual(Object.keys(seatPlan.byCategory).sort(), ["agy-state", "codex-seats", "pi-state"]);
    // Kept counts only the selected sections: the live seat in each of the three, plus the unreadable pi seat.
    assert.equal(seatPlan.keptCount, 4);

    // A refusal raised by an unselected section's scan still refuses the selected run (fail-closed is global).
    const refusedSeats = run(["--json", "--sections", "handover"], { readLiveSeats: () => null });
    assert.equal(refusedSeats.rc, EXIT_REFUSED);
    assert.equal(parseJsonPlan(refusedSeats.out).candidates.length, 0);
    rmSync(join(orHome, "rsi", "deploys", "release-live", "release-record.json"));
    const refusedDeploy = run(["--json", "--sections", "codex-seats"]);
    assert.equal(refusedDeploy.rc, EXIT_REFUSED, "rsi-deploys live-deploy refusal holds when rsi-deploys is not selected");
    touchWithAge(join(orHome, "rsi", "deploys", "release-live", "release-record.json"), JSON.stringify({ target: "542a1e4e2b0adaff85dd3bbe1ab20c7bbb57005a" }), OLD_10D);

    // Human plan: the selection line appears only when selected; the default output has no such line.
    const human = run(["--sections", "handover"]);
    assert.equal(human.rc, EXIT_OK);
    assert.match(human.out, /^Sections: handover \(only these are planned and applied\)$/m);
    assert.match(human.out, /\[handover\]/);
    assert.doesNotMatch(human.out, /\[(rsi-deploys|codex-seats|pi-state|agy-state|cos-gates|live-seat-bulk-evidence|retired-seat-workspaces)\]/);
    const humanDefault = run([]);
    assert.doesNotMatch(humanDefault.out, /^Sections:/m);
  } finally {
    for (const p of lockedPaths) {
      try { chmodSync(p, 0o700); } catch { /* ignore */ }
    }
    rmSync(base, { recursive: true, force: true });
  }
});
