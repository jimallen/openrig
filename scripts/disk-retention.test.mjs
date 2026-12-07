import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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
  formatBytes,
  formatHumanPlan,
  HOUR_MS,
  isReferencedByActiveProcess,
  main,
  parseArgs,
  parseRigPsNodesJson,
  verifyNoSymlinkEscape,
} from "./disk-retention.mjs";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const OLD_10D = NOW - 10 * DAY_MS;
const RECENT_2D = NOW - 2 * DAY_MS;
const OLD_36H = NOW - 36 * HOUR_MS;
const RECENT_6H = NOW - 6 * HOUR_MS;

function touchWithAge(filePath, content, mtimeMs) {
  writeFileSync(filePath, content);
  const t = new Date(mtimeMs);
  utimesSync(filePath, t, t);
}

function setDirMtime(dirPath, mtimeMs) {
  const t = new Date(mtimeMs);
  utimesSync(dirPath, t, t);
}

test("parseArgs parses defaults, env OPENRIG_HOME, flags, and rejects invalid inputs", () => {
  const defaults = parseArgs([], { OPENRIG_HOME: "/custom/openrig" });
  assert.equal(defaults.help, false);
  assert.equal(defaults.apply, false);
  assert.equal(defaults.json, false);
  assert.equal(defaults.openrigHome, "/custom/openrig");
  assert.equal(defaults.workspacesDir, null);
  assert.equal(defaults.keepDeploys, 10);
  assert.equal(defaults.deployMinAgeHours, 24);
  assert.equal(defaults.minAgeDays, 7);
  assert.equal(defaults.gatesMinAgeDays, 7);
  assert.equal(defaults.keepGates, 20);
  assert.equal(defaults.liveSeatsOverride, null);

  const custom = parseArgs([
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
    "--apply",
  ]);
  assert.equal(custom.apply, true);
  assert.equal(custom.json, true);
  assert.equal(custom.keepDeploys, 5);
  assert.equal(custom.deployMinAgeHours, 12);
  assert.equal(custom.minAgeDays, 14);
  assert.equal(custom.gatesMinAgeDays, 3);
  assert.equal(custom.keepGates, 10);
  assert.deepEqual(custom.liveSeatsOverride, ["exec-cos@openrig", "verify-qa@openrig"]);

  assert.deepEqual(parseArgs(["--live-seats", ""]).liveSeatsOverride, []);
  assert.deepEqual(parseArgs(["--help"]), { help: true });

  assert.throws(() => parseArgs(["--keep-deploys", "0"]), /integer >= 1/);
  assert.throws(() => parseArgs(["--min-age-days", "-1"]), /integer >= 0/);
  assert.throws(() => parseArgs(["--keep-gates", "abc"]), /integer >= 0/);
  assert.throws(() => parseArgs(["--openrig-home"]), /requires a value/);
  assert.throws(() => parseArgs(["--openrig-home", "--apply"]), /requires a value/);
  assert.throws(() => parseArgs(["--bogus"]), /unknown argument/);
});

test("parseRigPsNodesJson parses real rig ps schema and fails closed on malformed JSON", () => {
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
  // Sibling prefix must NOT falsely match!
  assert.equal(isReferencedByActiveProcess("/srv/example/My Work/openrig/rsi/deploys/rel", active), false);
  assert.equal(isReferencedByActiveProcess("/srv/example/work/openrig/.workspaces/verify-qa/qa-home-1", active), false);
});

test("classifyDeployEntries keeps newest N, recent entries, symlinks, verdicts, and active paths", () => {
  const entries = [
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
  });
  // Sorted newest first among eligible: d-recent (idx 0, kept), d-old-prune (idx 1, kept),
  // d-newest (idx 2, OLD_10D -> candidate), d-second (idx 3, OLD_10D -> candidate).
  assert.deepEqual(candidates.map((c) => c.name), ["d-newest", "d-second"]);
  assert.ok(kept.some((k) => k.name === "d-recent" && k.reason === "keep-newest-2"));
  assert.ok(kept.some((k) => k.name === "d-old-prune" && k.reason === "keep-newest-2"));
  assert.ok(kept.some((k) => k.name === "d-active" && k.reason === "in-use-by-process"));
  assert.ok(kept.some((k) => k.name === "current" && k.reason === "symlink-never-touched"));
  assert.ok(kept.some((k) => k.name === "receipt.json" && k.reason === "protected-verdict-file"));
});

test("classifyRuntimeSeatDirs protects live seats of matching runtime and prunes retired or switched-runtime seats", () => {
  const entries = [
    { name: "qual-pi@pi-qual", path: "/pi/qual-pi@pi-qual", mtimeMs: OLD_10D, sizeBytes: 500, isDir: true, isSymlink: false },
    { name: "verify-ops@openrig", path: "/pi/verify-ops@openrig", mtimeMs: OLD_10D, sizeBytes: 600, isDir: true, isSymlink: false },
    { name: "verify-qa3@openrig", path: "/pi/verify-qa3@openrig", mtimeMs: OLD_10D, sizeBytes: 700, isDir: true, isSymlink: false },
    { name: "recent@openrig", path: "/pi/recent@openrig", mtimeMs: RECENT_2D, sizeBytes: 800, isDir: true, isSymlink: false },
  ];
  const { candidates, kept } = classifyRuntimeSeatDirs(entries, {
    category: "pi-state",
    runtimeName: "pi",
    liveSeats: [
      { session: "qual-pi@pi-qual", runtime: "pi" },
      { session: "verify-ops@openrig", runtime: "claude-code" },
    ],
    minAgeMs: 7 * DAY_MS,
    nowMs: NOW,
    activePaths: [],
  });
  assert.deepEqual(candidates.map((c) => c.name), ["verify-ops@openrig", "verify-qa3@openrig"]);
  assert.ok(kept.some((k) => k.name === "qual-pi@pi-qual" && k.reason === "live-pi-seat"));
  assert.ok(kept.some((k) => k.name === "recent@openrig" && k.reason === "within-age-window"));
});

test("classifyWorkspaceEntries preserves infra, live non-bulk, and nested verdicts while selecting non-verdict bulk subdirs", () => {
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

test("buildRetentionPlan fails closed when liveSeats or activePaths is null", () => {
  const emptySnap = { rsiDeploys: [], handover: [], codexSeats: [], piState: [], workspaceSeats: [], cosGates: [] };
  const opts = parseArgs(["--openrig-home", "/tmp/x"]);
  const p1 = buildRetentionPlan({ snapshot: emptySnap, options: opts, liveSeats: null, activePaths: [], nowMs: NOW });
  assert.equal(p1.refused, true);
  assert.equal(p1.candidates.length, 0);
  assert.match(formatHumanPlan(p1, { apply: false }), /REFUSED/);

  const p2 = buildRetentionPlan({ snapshot: emptySnap, options: opts, liveSeats: [], activePaths: null, nowMs: NOW });
  assert.equal(p2.refused, true);
  assert.equal(executeRetentionPlan(p2, { apply: true, trashPath: () => { throw new Error("must not run"); } }).exitCode, EXIT_REFUSED);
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
  assert.equal(partial.results[0].ok, false);
  assert.equal(partial.results[1].ok, true);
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

test("verifyNoSymlinkEscape refuses symlink root, intermediate symlink, symlink leaf, and outside target", () => {
  const base = mkdtempSync(join(tmpdir(), "xdez-symlink-"));
  try {
    const root = join(base, "root");
    const outside = join(base, "outside");
    mkdirSync(join(root, "real"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    touchWithAge(join(root, "real", "ok.log"), "ok", OLD_10D);
    touchWithAge(join(outside, "secret.txt"), "secret", OLD_10D);
    symlinkSync(outside, join(root, "link-dir"));
    symlinkSync(join(outside, "secret.txt"), join(root, "real", "link-leaf"));
    symlinkSync(root, join(base, "link-root"));

    assert.equal(verifyNoSymlinkEscape(root, join(root, "real", "ok.log")), join(root, "real", "ok.log"));
    assert.throws(() => verifyNoSymlinkEscape(root, outside), /escapes root/);
    assert.throws(() => verifyNoSymlinkEscape(root, root), /escapes root/);
    assert.throws(() => verifyNoSymlinkEscape(join(base, "link-root"), join(base, "link-root", "real", "ok.log")), /root is a symlink/);
    assert.throws(() => verifyNoSymlinkEscape(root, join(root, "link-dir", "secret.txt")), /symlink component refused/);
    assert.throws(() => verifyNoSymlinkEscape(root, join(root, "real", "link-leaf")), /symlink component refused/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("end-to-end main() dry-run vs --apply --trash-dir preserves verdicts, rollback, live seats, and avoids basename collisions", () => {
  const base = mkdtempSync(join(tmpdir(), "xdez-e2e-"));
  try {
    const orHome = join(base, "openrig");
    const wsDir = join(base, "workspaces");
    const trashDir = join(base, "trash");

    // RSI deploys: 3 dirs; keep-deploys=1 -> 2 old pruned, 1 newest kept.
    for (const [name, mtime] of [["d1", OLD_10D], ["d2", OLD_10D + 1000], ["d3", OLD_10D + 2000]]) {
      const p = join(orHome, "rsi", "deploys", name);
      mkdirSync(p, { recursive: true });
      touchWithAge(join(p, "bundle.bin"), "x".repeat(64), mtime);
      setDirMtime(p, mtime);
    }

    // Retired codex + pi seats vs live pi seat.
    for (const [sub, seat, mtime] of [
      ["codex-seats", "build-impl5@openrig", OLD_10D],
      ["state/pi", "verify-qa3@openrig", OLD_10D],
      ["state/pi", "qual-pi@pi-qual", OLD_10D],
    ]) {
      const p = join(orHome, sub, seat);
      mkdirSync(p, { recursive: true });
      touchWithAge(join(p, "state.db"), "db", mtime);
      setDirMtime(p, mtime);
    }

    // Two different seats with identical subdir basename `private-home` (tests collision-safe relPath trashing)
    // alongside `.md`/`.json` verdicts that MUST survive.
    for (const seat of ["verify-qa3", "verify-qa2"]) {
      const ev = join(wsDir, seat, "pd8o-evidence");
      const ph = join(ev, "private-home");
      mkdirSync(ph, { recursive: true });
      touchWithAge(join(ph, "cache.bin"), "cache-bytes", OLD_10D);
      setDirMtime(ph, OLD_10D);
      touchWithAge(join(ev, "ddd-report.json"), "{\"ok\":true}", OLD_10D);
      touchWithAge(join(ev, "verdict.md"), "# PASS", OLD_10D);
      setDirMtime(ev, OLD_10D);
      setDirMtime(join(wsDir, seat), OLD_10D);
    }
    // Live seat non-bulk file must survive.
    touchWithAge(join(wsDir, "verify-qa2", "notes.txt"), "keep me", OLD_10D);
    // Infrastructure dir must survive.
    mkdirSync(join(wsDir, ".beads"), { recursive: true });
    touchWithAge(join(wsDir, ".beads", "issues.jsonl"), "{}", OLD_10D);

    const liveSeats = [
      { session: "qual-pi@pi-qual", runtime: "pi" },
      { session: "verify-qa2@openrig", runtime: "agy" },
    ];
    const commonDeps = {
      nowMs: NOW,
      readLiveSeats: () => liveSeats,
      readActivePaths: () => [],
    };

    // 1. Dry-run default touches NOTHING and reports candidates in JSON.
    const dryLogs = [];
    const dryExit = main(
      ["--openrig-home", orHome, "--workspaces-dir", wsDir, "--keep-deploys", "1", "--json"],
      { ...commonDeps, log: (s) => dryLogs.push(s), logErr: () => {} },
    );
    assert.equal(dryExit, EXIT_OK);
    const dryPayload = JSON.parse(dryLogs.join("\n"));
    assert.equal(dryPayload.apply, false);
    assert.equal(dryPayload.refused, false);
    assert.ok(dryPayload.candidates.length >= 6);
    assert.equal(dryPayload.candidates.some((c) => c.path.endsWith(".md") || c.path.endsWith(".json")), false);
    assert.equal(existsSync(join(orHome, "rsi", "deploys", "d1")), true);
    assert.equal(existsSync(join(wsDir, "verify-qa3", "pd8o-evidence", "private-home")), true);

    // 2. Fail-closed when live-seat lookup returns null.
    const refusedExit = main(
      ["--openrig-home", orHome, "--workspaces-dir", wsDir, "--keep-deploys", "1", "--trash-dir", trashDir, "--apply"],
      { nowMs: NOW, readLiveSeats: () => null, readActivePaths: () => [], log: () => {}, logErr: () => {} },
    );
    assert.equal(refusedExit, EXIT_REFUSED);
    assert.equal(existsSync(join(orHome, "rsi", "deploys", "d1")), true);

    // 3. Usage error exits EXIT_USAGE.
    assert.equal(main(["--unknown-flag"], { ...commonDeps, log: () => {}, logErr: () => {} }), EXIT_USAGE);

    // 4. --apply --trash-dir moves ONLY predicted candidates without collision and preserves all protected paths.
    const applyLogs = [];
    const applyExit = main(
      ["--openrig-home", orHome, "--workspaces-dir", wsDir, "--keep-deploys", "1", "--trash-dir", trashDir, "--apply", "--json"],
      { ...commonDeps, log: (s) => applyLogs.push(s), logErr: () => {} },
    );
    assert.equal(applyExit, EXIT_OK);
    const applyPayload = JSON.parse(applyLogs.join("\n"));
    assert.equal(applyPayload.apply, true);
    assert.ok(applyPayload.results.every((r) => r.ok));

    // Kept: newest deploy, live pi seat, live non-bulk, infra, ALL verdicts.
    assert.equal(existsSync(join(orHome, "rsi", "deploys", "d3")), true);
    assert.equal(existsSync(join(orHome, "state", "pi", "qual-pi@pi-qual")), true);
    assert.equal(existsSync(join(wsDir, "verify-qa2", "notes.txt")), true);
    assert.equal(existsSync(join(wsDir, ".beads", "issues.jsonl")), true);
    assert.equal(existsSync(join(wsDir, "verify-qa3", "pd8o-evidence", "ddd-report.json")), true);
    assert.equal(existsSync(join(wsDir, "verify-qa3", "pd8o-evidence", "verdict.md")), true);
    assert.equal(existsSync(join(wsDir, "verify-qa2", "pd8o-evidence", "ddd-report.json")), true);
    assert.equal(existsSync(join(wsDir, "verify-qa2", "pd8o-evidence", "verdict.md")), true);

    // Trashed & recoverable under trashDir (including BOTH same-basename private-home dirs!).
    assert.equal(existsSync(join(orHome, "rsi", "deploys", "d1")), false);
    assert.equal(existsSync(join(orHome, "rsi", "deploys", "d2")), false);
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
