// workspaces-42t: a recursive delete of a computed path deletes only what its caller made. On 2026-11-19 a test mutant turned a
// teardown into a recursive delete of /tmp. This census reads every product source (packages/*/src), every test source
// (packages/*/test), the repository-root test/ (the suites' setup and teardown) and packages/daemon/assets (the scripts and hooks
// the daemon ships) with the TypeScript parser
// (helpers/scoped-delete-census.ts): each recursive delete (an fs rm/rmdir whose options set `recursive`, rimraf, trash, a spawn of
// `rm -r`/`rm -f` or `gio trash`) is either PROVABLE, its target only ever a directory the same code made with mkdtemp (or a literal
// path inside one), or listed below by its file, its enclosing function and its target text, with the reason it deletes only what
// its caller made. The list must match the tree exactly, by count, so an entry cannot go stale and a new unprovable delete is a
// decision, not a silent pass. A temporary directory that crosses a function boundary goes through adapters/owned-temp.ts
// (makeOwnedTemp, removeOwnedTemp), which refuses at run time any path this process did not make.
//
// Non-recursive forced deletes (`rmSync(p, { force: true })`, a literal `rm -f file`) cannot take a tree: without `recursive` they
// remove one file or an empty directory and fail on anything else. They are pinned by file below, so a new one is a decision too.
// The classifier fails closed (verify-sec F1, F2): a target written any way it does not fully read, options with a spread or a
// computed key, and an rm or delete command it cannot read all count as unprovable recursive deletes.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { scanDeletes } from "./helpers/scoped-delete-census.js";
import { MAX_LOAD_SCALE, censusTimeout } from "./helpers/wait-timeout.js";

// workspaces-8or4: this census costs 32.8 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(32_800) });

const PACKAGES = fileURLToPath(new URL("../../", import.meta.url));

const DECLARATION = /\.d\.[cm]?ts$/;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return ["node_modules", "dist"].includes(e.name) ? [] : sources(full);
    return /\.[cm]?[jt]sx?$/.test(e.name) && !DECLARATION.test(e.name) ? [full] : []; // TypeScript and JavaScript, every module flavour
  });
}

/** Every file under `dir` (node_modules and dist aside), walked independently of sources(). */
function everyFile(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .filter((f) => !relative(dir, f).split(/[\\/]/).some((seg) => seg === "node_modules" || seg === "dist"));
}

/** Files that hold no code the census could read. */
const NON_CODE = /\.(md|ya?ml|jsonl?|txt|base64|css)$|(^|[/.])(LICENSE|VENDORED)$/; // a license or vendoring note, also as <name>.LICENSE
/** Code in another language, read by hand (verify-sec, part 2 #3): none deletes recursively. */
const OTHER_LANGUAGE: Record<string, string> = {
  "daemon/test/fixtures/__init__.py": "package marker; deletes nothing",
  "daemon/test/fixtures/rig_here_scheme.py": "deletes nothing",
  "daemon/test/helpers/__init__.py": "package marker; deletes nothing",
  "daemon/test/helpers/delivery_seat.py": "only os.remove of its own single marker files under its base directory (no tree delete); its subprocess bridge validates the absolute node and relay paths from argv: the callers (delivery-review.real.test.ts, cross-host-messages.real.test.ts) pass process.execPath and assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs, whose deletes are non-recursive rmSync(..., { force: true }) of single files (read by hand: assets/ is not a census root)",
  "daemon/test/helpers/inotify-enospc-shim.c": "deletes nothing",
  "daemon/test/helpers/relay-of229.fixture": "frozen d05bcda2 CommonJS relay fixture (sha256 c5885930c3340188f078f7da21e471fe854c01a9e04c479b7289964b3c337940, staged to temp .cjs by delivery-review-harness.ts); read by hand: only two non-recursive single-file fs.rmSync(..., { force: true }) calls (lines 281, 367), zero recursive deletes",
};

/** A completeness check is useful only if every accounted source reaches the scanner exactly once. */
function expectScannedFiles(accounted: string[], scanned: string[], section: string): void {
  expect([...scanned].sort(), `${section}: scanned files differ from accounted source files`).toEqual([...accounted].sort());
}

/** Reads one tree's sources and returns the unprovable recursive deletes by key, the files read, and the provable keys. */
function census(sub: "src" | "test"): { unprovable: Record<string, number>; files: number; provable: string[]; single: Record<string, number>; recursive: number; tampering: Record<string, string[]> } {
  // Fail closed (verify-sec F5): every package (a folder of packages/ with a package.json) has this tree, read without error and
  // yielding files; a root that cannot be read throws here instead of dropping out.
  const packages = readdirSync(PACKAGES, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(PACKAGES, e.name, "package.json"))).map((e) => e.name);
  expect(packages.sort()).toEqual(expect.arrayContaining(["cli", "daemon", "tui", "ui"]));
  const perRoot = packages.map((p) => ({ p, files: sources(join(PACKAGES, p, sub)) }));
  for (const { p, files } of perRoot) {
    expect(files.length, `packages/${p}/${sub} yields no source file`).toBeGreaterThan(0);
    // Positive per root (verify-sec, part 2 #3): every file on disk is read, a declaration, non-code, or other-language code read by hand.
    const read = new Set(files);
    const unaccounted = everyFile(join(PACKAGES, p, sub)).filter((f) => !read.has(f) && !DECLARATION.test(f) && !NON_CODE.test(f)
      && !(relative(PACKAGES, f).replace(/\\/g, "/") in OTHER_LANGUAGE));
    expect(unaccounted.map((f) => relative(PACKAGES, f)), `packages/${p}/${sub}: files the census neither read nor accounted for`).toEqual([]);
  }
  const files = perRoot.flatMap((r) => r.files);
  const scans = files.map((f) => ({ file: relative(PACKAGES, f).replace(/\\/g, "/"), scan: scanDeletes(relative(PACKAGES, f).replace(/\\/g, "/"), readFileSync(f, "utf8"), f) }));
  expectScannedFiles(perRoot.flatMap((r) => r.files).map((f) => relative(PACKAGES, f).replace(/\\/g, "/")), scans.map((x) => x.file), `packages/${sub}`);
  const found = scans.flatMap((x) => x.scan.recursive);
  const unprovable: Record<string, number> = {};
  for (const d of found.filter((x) => !x.provable)) unprovable[d.key] = (unprovable[d.key] ?? 0) + 1;
  const single = Object.fromEntries(scans.filter((x) => x.scan.forcedSingle > 0).map((x) => [x.file, x.scan.forcedSingle]));
  // CoS ruling 3: eval and Function / new Function are refused in product sources (none existed when this was added).
  if (sub === "src") expect(scans.filter((x) => x.scan.dynamicCode > 0).map((x) => x.file), "eval / new Function in product sources").toEqual([]);
  const tampering = Object.fromEntries(scans.filter((x) => x.scan.tampering.length > 0).map((x) => [x.file, x.scan.tampering]));
  return { unprovable, files: files.length, provable: found.filter((x) => x.provable).map((x) => x.key), single, recursive: found.length, tampering };
}
/**
 * Test code that may replace a provenance function (a module mock, a spy, a write, or the module handed on), by file, with why the
 * provenance the census trusts still holds in every module that file loads (verify-sec, part 2 second review F1). In the file itself a
 * replaced function is never trusted; a module the test loads cannot see the mock, so each one is a decision recorded here.
 */
const TAMPERING_TESTS: Record<string, { sites: string[]; why: string }> = {
  "cli/test/bootstrap-source-paths.test.ts": { sites: ["spyOn(<path>, \"resolve\"): path.resolve"], why: "the spy answers path.win32.resolve only for the one-argument call naming the fixture's rig.yaml (a file path, never a temp root) and passes every other call to the real resolve; the test also asserts that branch was never taken" },
  "daemon/test/codex-skill-projection.test.ts": { sites: ["a path module value handed on (buildPlan.call( { deps: { fsOps, rigRepo: { getRigClaudeMana): path.*"], why: "Node's path is handed to buildPlan as its path dependency, which reads it; nothing in daemon/src writes a member of a path binding (no `nodePath.x =` or `nodePath[...]` anywhere)" },
  "daemon/test/helpers/delivery-relay-pause.cjs": { sites: ["a fs module value handed on (link.call(fs, from, to)): fs.*"], why: "a --require preload for the relay child: it replaces only fs.linkSync (not a provenance function) and calls the saved original with fs as `this`" },
  "daemon/test/helpers/relay-crash-preload.cjs": { sites: ["a fs module value handed on (link.call(fs, from, to)): fs.*"], why: "a --require preload for the relay child: it replaces only fs.linkSync (not a provenance function) and calls the saved original with fs as `this`" },
  "daemon/test/hermetic-env-setup-failure.test.ts": { sites: ["mock(\"node:fs\") replaces mkdtempSync: fs.mkdtempSync"], why: "the mock's mkdtempSync calls the real one and returns its result unchanged (it records the directory to check its removal)" },
  "daemon/test/slack-inbound-files.test.ts": { sites: ["spyOn(<path>, \"resolve\"): path.resolve"], why: "the scoped spy simulates an escaped inbound attachment path, uses a no-op mkdir and a recording write, performs no deletes and is restored in finally" },
  "daemon/test/replace-file.test.ts": { sites: ["spyOn(<fs>, \"mkdtempSync\"): fs.mkdtempSync"], why: "the spies only throw (the staging failure under test): a replaced mkdtempSync never yields a path; this file's own afterEach delete is listed above" },
  "daemon/test/rlah5-macos-c4-open.test.ts": { sites: ["spyOn(<fs>, \"realpathSync\"): fs.realpathSync"], why: "reproduces the old non-Linux TOCTOU interleaving (restores d before realpathSync(d) and delegates to the real realpathSync); mockRestore runs in finally before removeOwnedTemp" },
};

const REPO = fileURLToPath(new URL("../../../", import.meta.url));

/** workspaces-w7o: two roots outside the packages' src and test trees, keyed by their path from the repository root. */
const EXTRA_ROOTS = ["test", "packages/daemon/assets"];
/** Code in another language under the extra roots, read by hand: none deletes recursively. */
const OTHER_LANGUAGE_EXTRA: Record<string, string> = {
  "packages/daemon/assets/plugins/openrig-core/skills/openrig-operating-model/scripts/compose.py": "deletes nothing; its one subprocess resolves rig and runs an allowlisted `config get <key>` query",
  "packages/daemon/assets/plugins/openrig-core/skills/openrig-operating-model/scripts/scaffold.sh": "deletes nothing: mkdir -p and cp of its own templates",
  "packages/daemon/assets/plugins/openrig-core/skills/openrig-operating-model/scripts/trace-due.sh": "deletes nothing: find, stat and date reads",
  "packages/daemon/assets/plugins/openrig-core/skills/openrig-operating-model/scripts/trace-stamp.sh": "deletes nothing: touches one stamp file",
  "packages/daemon/assets/plugins/openrig-core/skills/openrig-operating-model/scripts/trunk-diff.sh": "deletes nothing: writes a mktemp file and mv's it over its own state file",
  "packages/daemon/assets/plugins/openrig-core/skills/refocusing/scripts/trace-to-root.py": "deletes nothing; its subprocesses all run `rig ...` (a literal command word)",
};

/** The census of the extra roots: the same reading, accounting and fail-closed rules as census(), per root. */
function censusExtra(): { unprovable: Record<string, number>; provable: string[]; single: Record<string, number>; recursive: number; tampering: Record<string, string[]>; dynamic: string[] } {
  const perRoot = EXTRA_ROOTS.map((r) => ({ r, files: sources(join(REPO, r)) }));
  for (const { r, files } of perRoot) {
    expect(files.length, `${r} yields no source file`).toBeGreaterThan(0);
    const read = new Set(files);
    const unaccounted = everyFile(join(REPO, r)).filter((f) => !read.has(f) && !DECLARATION.test(f) && !NON_CODE.test(f)
      && !(relative(REPO, f).replace(/\\/g, "/") in OTHER_LANGUAGE_EXTRA));
    expect(unaccounted.map((f) => relative(REPO, f)), `${r}: files the census neither read nor accounted for`).toEqual([]);
  }
  const scans = perRoot.flatMap((x) => x.files).map((f) => {
    const file = relative(REPO, f).replace(/\\/g, "/");
    return { file, scan: scanDeletes(file, readFileSync(f, "utf8"), f) };
  });
  expectScannedFiles(perRoot.flatMap((r) => r.files).map((f) => relative(REPO, f).replace(/\\/g, "/")), scans.map((x) => x.file), "extra roots");
  const found = scans.flatMap((x) => x.scan.recursive);
  const unprovable: Record<string, number> = {};
  for (const d of found.filter((x) => !x.provable)) unprovable[d.key] = (unprovable[d.key] ?? 0) + 1;
  return {
    unprovable, provable: found.filter((x) => x.provable).map((x) => x.key), recursive: found.length,
    single: Object.fromEntries(scans.filter((x) => x.scan.forcedSingle > 0).map((x) => [x.file, x.scan.forcedSingle])),
    tampering: Object.fromEntries(scans.filter((x) => x.scan.tampering.length > 0).map((x) => [x.file, x.scan.tampering])),
    dynamic: scans.filter((x) => x.scan.dynamicCode > 0).map((x) => x.file),
  };
}

const HOOKS = "packages/daemon/assets/plugins/openrig-core/hooks/scripts";
/** Recursive deletes the parser cannot prove under the extra roots, keyed from the repository root. */
const LISTED_EXTRA: Record<string, { count: number; why: string }> = {
  "test/hermetic-env.global.ts|teardownOnce|hcRegistry": { count: 1, why: "the run's hc scratch registry: createHcScratchRegistry (test/hc-scratch-tripwire.ts) makes it with mkdtemp and records it in HC_SCRATCH_REGISTRY_ENV, and teardown reads it only when this process owns it (ownsHcScratchRegistry)" },
  "test/hermetic-env.global.ts|removeFixtureHomes|dir": { count: 1, why: "a fixture home or its -user-home sibling read from the registry, removed only when its basename starts with the suite's own prefixes (.openrig-test-fixture-home-, .oh-), whatever the registry file says" },
  "test/hermetic-env.global.ts|removeFixtureHomes|registry": { count: 1, why: "the fixture registry: setup() makes it with mkdtemp and records it in OPENRIG_TEST_FIXTURE_REGISTRY; it is removed only by the process that owns it (ownsRegistry)" },
  "test/hermetic-env.setup.ts|afterAll(callback)|dir": { count: 1, why: "the fixture home this setup made with mkdtemp, and its `${h}-user-home` sibling this setup creates beside it" },
  [`${HOOKS}/refocus-health.cjs|<module>|spawnSync`]: { count: 1, why: "child_process spawnSync destructured from require; its one call runs `rig` (a literal); listed as a destructured spawn binding (CoS ruling 1)" },
  [`${HOOKS}/refocus.cjs|<module>|spawnSync`]: { count: 1, why: "child_process spawnSync destructured from require; its calls run `rig` and the trace renderer below; listed as a destructured spawn binding (CoS ruling 1)" },
  [`${HOOKS}/refocus.cjs|renderTrace|process.env["PYTHON"] || "python3"`]: { count: 1, why: "runs Python ($PYTHON or python3) on the shipped trace-to-root.py, which deletes nothing (read by hand above); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "packages/daemon/assets/agy-pre-tool-use-guard.mjs|runPreToolUseGuardBridge|spawnSync": { count: 1, why: "node:child_process spawnSync handed on (opts.spawnSyncFn ?? spawnSync, the test seam); runs the operator-configured runtime.agy.pre_tool_use_guard absolute executable with shell: false and a bounded timeout, and deletes nothing; used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
};
const SINGLE_EXTRA: Record<string, number> = { [`${HOOKS}/activity-relay.cjs`]: 2 };

/**
 * workspaces-ny5: the rest of the repository. Every file git tracks outside the package src/test trees and the two extra roots
 * is accounted for: code (read by the census), a declaration, non-code, or other-language code read by hand. Nothing is out of
 * scope by default: scripts/, the twin tooling and the daemon's scripts run on the owner's machine, and specs/ and skills/
 * ship (skills/_canonical is mirrored into packages/daemon/specs by scripts/mirror-skills.mjs; both copies are read).
 */
const REST_NON_CODE = /\.(png|gif|toml|env|list|gitignore)$|^docker\/testbed\/base-image$/;
const OTHER_LANGUAGE_REST: Record<string, string> = {
  "demo/run-proof.sh": "deletes nothing", "demo/run.sh": "deletes nothing",
  "docker/testbed/Dockerfile": "its rm -rf / rm -f lines run inside the image build, on paths of that image (apt lists, the files it copied into /tmp)",
  "docker/testbed/Dockerfile.scenarios": "deletes nothing: COPY and CMD only",
  "docker/testbed/entrypoint.sh": "deletes nothing",
  "docker/testbed/install-pinned-hc.sh": "rm -rf only its own tmp=$(mktemp -d), on exit",
  "local/bin/claude": "deletes nothing: execs claude or ollama", "local/bin/rig": "deletes nothing: execs rig",
  "local/bin/rig-claude": "deletes nothing: execs claude", "local/bin/rig-codex": "deletes nothing: execs codex",
  "local/bin/rig-herdr": "deletes nothing; its subprocesses run rig and tmux (literal command words)",
  "local/bin/rig-here": "deletes nothing; copies the spec into its own tempfile.mkdtemp, runs rig and tmux, then execs rig-herdr",
  "packages/daemon/context-packs-src/world-public/verify-world.sh": "rm -rf only its own probe <context root>/world-public-verify-$$, installed by this run (the root must be non-empty and the probe absent before it)",
  "packages/daemon/native/darwin-held-dir/darwin_held_dir.c": "deletes nothing: read-only darwin N-API v8 held-directory and C4 file-open source (openat/fstatat/readlinkat/fdopendir/F_GETPATH only)",
  "packages/daemon/native/darwin-held-dir/prebuilt/darwin-arm64/darwin_held_dir.node": "deletes nothing: prebuilt arm64 N-API v8 bundle compiled from packages/daemon/native/darwin-held-dir/darwin_held_dir.c (SHA-256 verified against manifest.json)",
  "packages/daemon/specs/agents/shared/skills/process/systematic-debugging/find-polluter.sh": "deletes nothing",
  "packages/test-system/scenarios/scripts/edg-bounce-gate.sh": "deletes nothing: writes ./.edg-bounce-failed-once on attempt 1 and exits 0 on attempt 2",
  "packages/test-system/scenarios/scripts/edg-max-hops-gate.sh": "deletes nothing: prints one line to stderr and exits 1",
  "packages/test-system/scenarios/scripts/edg-restart-gate.sh": "deletes nothing: appends one line to ./.edg-restart-runs and execs /bin/sleep or /usr/bin/sleep 20",
  "packages/ui/index.html": "its one inline script sets the theme class; deletes nothing",
  "packages/ui/twin/index.html": "a module script reference only",
  "scripts/bootstrap-product-factory-vps.sh": "deletes nothing",
  "scripts/build-package.sh": "rm -rf only the CLI package's own vendored daemon/ui/tui copies and node_modules/@openrig/daemon, under $REPO_ROOT found from the script's own location",
  "scripts/build-testbed-image.sh": "rm -rf only its own CONTEXT=$(mktemp -d) and rm -f its own INPUTS=$(mktemp); docker rm -f of its own container",
  "scripts/install.sh": "deletes nothing",
  "scripts/run-merge-gate.sh": "non-recursive rm -f of its own suite-cli.meta and suite-tui.meta files inside --log-dir; deletes no trees",
  "scripts/run-pr-scenarios.sh": "rm -rf only its own CONTEXT=$(mktemp -d); docker rm -f of its own container",
  "packages/cli/scripts/seat-tasks-bd": "deletes nothing: a launcher whose one statement imports seat-tasks-bd.mjs beside it, which this census reads (scripts/checkjs-census.test.mjs refuses any other code in it)",
  "scripts/smoke-fresh-install.sh": "rm -rf only its own WORK=$(mktemp -d), and rm -f only the one tarball this run packed, by the exact name npm pack printed (a plain name, a regular file, not a link)",
  "scripts/vm-bootstrap/two-daemon-start.sh": "deletes nothing: its rm -rf is text in the printed reset instructions (a heredoc), never run",
};

/** The rest-of-repository census: git's tracked files outside every other root, read and accounted for as the others are. */
function censusRest(): { unprovable: Record<string, number>; provable: string[]; single: Record<string, number>; recursive: number; tampering: Record<string, string[]>; files: number } {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: REPO, encoding: "utf8" }).split("\0").filter(Boolean);
  const inOtherRoot = (f: string): boolean => /^packages\/[^/]+\/(src|test)\//.test(f) || EXTRA_ROOTS.some((r) => f.startsWith(`${r}/`));
  const rest = tracked.filter((f) => !inOtherRoot(f));
  const code = rest.filter((f) => /\.[cm]?[jt]sx?$/.test(f) && !DECLARATION.test(f));
  const unaccounted = rest.filter((f) => !code.includes(f) && !DECLARATION.test(f) && !NON_CODE.test(f) && !REST_NON_CODE.test(f) && !(f in OTHER_LANGUAGE_REST));
  expect(unaccounted, "tracked files outside every root that the census neither reads nor accounts for").toEqual([]);
  expect(Object.keys(OTHER_LANGUAGE_REST).filter((f) => !rest.includes(f)), "hand-read pins that name no tracked file").toEqual([]);
  const scans = code.map((file) => ({ file, scan: scanDeletes(file, readFileSync(join(REPO, file), "utf8"), join(REPO, file)) }));
  expectScannedFiles(code, scans.map((x) => x.file), "rest of repository");
  const found = scans.flatMap((x) => x.scan.recursive);
  const unprovable: Record<string, number> = {};
  for (const d of found.filter((x) => !x.provable)) unprovable[d.key] = (unprovable[d.key] ?? 0) + 1;
  return {
    unprovable, provable: found.filter((x) => x.provable).map((x) => x.key), recursive: found.length, files: code.length,
    single: Object.fromEntries(scans.filter((x) => x.scan.forcedSingle > 0).map((x) => [x.file, x.scan.forcedSingle])),
    tampering: Object.fromEntries(scans.filter((x) => x.scan.tampering.length > 0).map((x) => [x.file, x.scan.tampering])),
  };
}

const RULE1 = "used as a value or destructured, so its later calls are not traced; listed (CoS ruling 1, fail closed)";
const RULE2 = "its command word is not a literal, so it is listed (CoS ruling 2)";
const UPGRADE = ["packages/daemon/specs/agents/shared/skills/core/openrig-upgrade/scripts"];
/** Recursive deletes the parser cannot prove in the rest of the repository, keyed from the repository root. */
const LISTED_REST: Record<string, { count: number; why: string }> = {
  "demo/scripts/common.ts|runCommand|command": { count: 1, why: `the demo's command runner: runs the commands the demo scripts name; ${RULE2}` },
  "packages/cli/scripts/check-abi.mjs|<module>|spawnSync": { count: 1, why: `child_process spawnSync from a dynamic import; ${RULE1}` },
  "packages/cli/scripts/check-abi.mjs|openNativeDatabase|spawnSync": { count: 1, why: `spawnSync handed to openInChildProcess, which runs node on better-sqlite3; ${RULE1}` },
  "packages/daemon/scripts/copy-workflow-specs.mjs|<module>|targetDir": { count: 1, why: "<this package>/dist/builtins/workflow-specs, found from the script's own location (workspaces-ny5: it was relative to the working directory), and rebuilt from src/ each build" },
  "packages/daemon/scripts/probe-health-calibration.mjs|cli|execFile": { count: 1, why: `execFile promisified; it runs node on the CLI; ${RULE1}` },
  "packages/daemon/scripts/probe-health-diagnosis.mjs|run|execFile": { count: 1, why: `execFile promisified; it runs node on the CLI; ${RULE1}` },
  "packages/daemon/scripts/probe-passive-ceremony.mjs|cli|execFile": { count: 1, why: `execFile promisified; it runs node on the CLI; ${RULE1}` },
  ...Object.fromEntries(UPGRADE.flatMap((d) => [
    [`${d}/backup-sqlite.mjs|<module>|sqlite`, { count: 2, why: `runs sqlite3 ($OPENRIG_SQLITE_BIN) for .backup and an integrity check; ${RULE2}` }],
    [`${d}/inspect-upgrade.mjs|probe|rig`, { count: 1, why: `runs rig ($OPENRIG_RIG_BIN) read-only probes; ${RULE2}` }],
    [`${d}/migrate-telemetry-state-0.5.9.mjs|inventoryClaudeSeats|rig`, { count: 1, why: `runs rig ps; ${RULE2}` }],
    [`${d}/migrate-telemetry-state-0.5.9.mjs|rollback|destination`, { count: 1, why: "rollback of this migration: removes only the copies this run made (copiedRoots) under the library's target root, newest first, without force" }],
  ])),
  "packages/test-system/evals/generate-eval-fixtures.mjs|<module>|ROOT": { count: 1, why: "<this script's folder>/fixtures, found from its own location and regenerated whole" },
  "packages/ui/twin/capture/a11y-scan.ts|launch|chrome": { count: 1, why: `launches the Chrome binary it located; ${RULE2}` },
  "packages/ui/twin/capture/asciicast.ts|captureCommandCast|input.command": { count: 1, why: `records the command its caller names; ${RULE2}` },
  "packages/ui/twin/capture/owned-chrome.ts|reap|input.profile": { count: 1, why: "removed only after profileProblem passes: a real directory directly in the run's temp folder, named twin-a11y-XXXXXX, owned by this user" },
  "packages/ui/twin/capture/twin-capture.ts|captureScreenshot|chrome": { count: 1, why: `runs the Chrome binary it located; ${RULE2}` },
  "scripts/build-testbed-cli-pack.test.mjs|test(callback)|rigBin": { count: 1, why: `runs the rig binary this test installed under its own mkdtemp prefix; ${RULE2}` },
  "scripts/check-docs-guard.mjs|listTrackedDocsPaths|execFileSync": { count: 1, why: `the default exec of git ls-files; ${RULE1}` },
  "scripts/check-docs-guard.test.mjs|listTrackedDocsPaths(callback)|command": { count: 1, why: `the injected exec; its one call runs git; ${RULE2}` },
  "scripts/check-docs-guard.test.mjs|test(callback)|rmSync": { count: 1, why: `rmSync destructured from a dynamic import; it removes the test's own mkdtemp repo; ${RULE1}` },
  "scripts/ci-macos-process-probe.mjs|observe|file": { count: 1, why: `runs the ps binary under test; ${RULE2}` },
  'scripts/disk-retention.mjs|makeTrashAdapter|["version"]': { count: 1, why: "runs `gio version` to check whether gio trash is installed (deletes nothing; census counts any gio spawn fail-closed) (workspaces-xdez)" },
  'scripts/disk-retention.mjs|trashWithGio|["trash", "--", safePath]': { count: 1, why: "dry-run-by-default retention tool (--apply only) moving classified expired targets to system trash after verifyNoSymlinkEscape(namedRoot, path) checks every component from --openrig-home/--workspaces-dir, live-seat (including sanitized Codex names), live-deploy, open-fd/cwd/argv active-process fail-closed checks, and .md/.json verdict preservation (workspaces-xdez)" },
  "scripts/gate-lane.mjs|realExec|cmd": { count: 1, why: `runs the gate's own ledger commands; ${RULE2}` },
  "scripts/gate-lane-run.mjs|cleanStaleVendoredBundle|rmSync": { count: 1, why: `the injectable remover's default; ${RULE1}` },
  "scripts/gate-lane-run.mjs|cleanStaleVendoredBundle|vendored": { count: 1, why: "<repo root>/packages/cli/daemon, the CLI package's vendored daemon copy that package-time assembly makes; its callers pass the repository root" },
  "scripts/gate-lane-run.mjs|runLegs|s.cmd": { count: 1, why: `runs the gate's own legs; ${RULE2}` },
  "scripts/gate-tiers.mjs|<anonymous>|command": { count: 1, why: `the tier runner's exec; ${RULE2}` },
  "scripts/gate-tiers.mjs|runTier|homes.root": { count: 1, why: "the scratch homes root scratchHomes() makes with mkdtemp for this tier (the parser does not trace it through the conditional)" },
  "scripts/gate-tiers.mjs|spawnSyncStatus|command": { count: 1, why: `runs git and the tier commands; ${RULE2}` },
  "scripts/generate-context-packs.mjs|main|OUT": { count: 1, why: "the default packages/daemon/context-packs or the OPENRIG_PACKS_OUT test seam, judged alike: only a folder that is absent, an empty real folder, or a real folder holding this generator's marker (workspaces-ny5: refuseToReplace)" },
  "scripts/generate-context-packs.test.mjs|test(callback)|a.base": { count: 1, why: "scratch()'s mkdtemp base" },
  "scripts/generate-context-packs.test.mjs|test(callback)|b.base": { count: 1, why: "scratch()'s mkdtemp base" },
  "scripts/install.test.mjs|<anonymous>|f.pkg": { count: 1, why: "the fixture package folder inside this test's own mkdtemp root, replaced by a file for the case under test" },
  "scripts/lint-eslint.mjs|prepareCache|join(parent, entry)": { count: 1, why: "stale entries of its own cache folder <git dir>/openrig-lint-eslint-cache, every one but the current key" },
  "scripts/lint-shell.mjs|<module>|checker": { count: 2, why: "runs the absolute ShellCheck path returned by the hash-verifying provisioner; ShellCheck reads and deletes nothing; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "scripts/mirror-skills.mjs|applyMode|execFileSync": { count: 1, why: `the default exec (rsync); ${RULE1}` },
  "scripts/mirror-skills.mjs|checkModeAbsolute|execFileSync": { count: 1, why: `the default exec (rsync); ${RULE1}` },
  "scripts/mirror-skills.mjs|checkMode|execFileSync": { count: 1, why: `the default exec (rsync); ${RULE1}` },
  "scripts/mirror-skills.mjs|regeneratePublicSkills|execFileSync": { count: 1, why: `the default exec; ${RULE1}` },
  "scripts/mirror-skills.mjs|runRsync|execFileSync": { count: 1, why: `the default exec (rsync); ${RULE1}` },
  "scripts/mirror-skills.mjs|stagePublicSkills|stagingRoot": { count: 1, why: "<temporaryRoot>/staging: its one caller, regeneratePublicSkills, passes a folder under its own mkdtemp root" },
  "scripts/mirror-skills.test.mjs|test(callback)|execFileSync": { count: 1, why: `execFileSync handed to checkMode (rsync --dry-run); ${RULE1}` },
  "scripts/portability-report.test.mjs|test(callback)|execFileSync": { count: 1, why: `destructured from a dynamic import; it runs git; ${RULE1}` },
  "scripts/portability-report.test.mjs|test(callback)|rmSync": { count: 3, why: `destructured from a dynamic import; each removes the test's own mkdtemp folder; ${RULE1}` },
  "scripts/portability-report.test.mjs|test(callback)|spawnSync": { count: 2, why: `destructured from a dynamic import; it runs node on the CLI; ${RULE1}` },
  "scripts/rewrite-daemon-imports.test.mjs|test(callback)|f.root": { count: 7, why: "the fixture's mkdtemp root" },
  "scripts/scenario-executor.mjs|<anonymous>|argv[0]": { count: 1, why: `runs the command it is given (timeout wrapper); ${RULE2}` },
  'scripts/testbed-hc-pin.test.mjs|withRoot(callback)|join(dest, "hc")': { count: 1, why: `runs the hc binary this test installed under its own root; ${RULE2}` },
  'scripts/testbed-hc-pin.test.mjs|withRoot(callback)|join(dest, "herdr-core")': { count: 1, why: `runs the herdr-core binary this test installed under its own root; ${RULE2}` },
};
const SINGLE_REST: Record<string, number> = {
  ...Object.fromEntries(UPGRADE.flatMap((d) => [[`${d}/backup-sqlite.mjs`, 1], [`${d}/migrate-telemetry-state-0.5.9.mjs`, 1], [`${d}/refresh-managed-plugin.mjs`, 1]])),
  "packages/ui/twin/capture/twin-capture.ts": 2, "scripts/build-testbed-cli-pack.test.mjs": 1, "scripts/gate-lane-hermeticity.test.mjs": 2,
  "scripts/gate-tiers.mjs": 1, "scripts/lint-eslint.mjs": 1, "scripts/rewrite-daemon-imports.test.mjs": 1,
};

const counts = (list: Record<string, { count: number }>): Record<string, number> => Object.fromEntries(Object.entries(list).map(([k, { count }]) => [k, count]));

const JIM_WORKSPACE = "Jim, 2026-11-19: workspace items are deletable by rm/delete/prune; targets are always <root>/<name> from a symlink-skipping scan";

/** Recursive deletes the parser cannot prove, by `<file>|<enclosing function>|<target>`: how many, and why each deletes only its own. */
const LISTED_SRC: Record<string, { count: number; why: string }> = {
  "cli/src/commands/destroy.ts|removePath|targetPath": { count: 1, why: "rig destroy's targets (state root, transcripts) come from configuration; executeDestroy refuses, before anything else, a target that is the filesystem root, the home directory or an ancestor of it (unsafeDestroyTarget)" },
  "cli/src/commands/scope.ts|action(callback)|sliceAbs": { count: 1, why: "the slice folder is claimed by an exclusive mkdirSync (EEXIST if another creator made it) and rolled back only when createdSlice" },
  "daemon/src/adapters/hook-seen-store.ts|HookSeenStore.discardSpool|this.spoolDir(seat)": { count: 1, why: "the store's own spool: <root>/<seatGateFolder(seat)>/spool, where seatGateFolder percent-encodes every '/' and '.'" },
  "daemon/src/adapters/hook-seen-store.ts|HookSeenStore.discardSpool|this.resentDir(seat)": { count: 1, why: "the store's own resend counts: <root>/<seatGateFolder(seat)>/resent" },
  "daemon/src/adapters/owned-temp.ts|remove|p": { count: 1, why: "removeOwnedTemp's remover: called only after the path is checked to be a directory makeOwnedTemp made, or inside one" },
  "daemon/src/adapters/plugin-vendor-fs.ts|removeTree|p": { count: 1, why: "the vendor swap's remover (plugin-vendor-service.ts): its staged tree (an exclusive makeDir), the old copy it renamed aside, and leftovers named .<plugin>.openrig-(staging|old)-* that only the swap creates" },
  "daemon/src/adapters/node-agent-image-shelf.ts|NodeAgentImageShelf.install|imageDir": { count: 1, why: "the image directory is created by an exclusive mkdirSync in this call and removed only when that install did not finish" },
  "daemon/src/adapters/node-agent-image-shelf.ts|NodeAgentImageShelf.discard|imageDir": { count: 1, why: "the port decides nothing: AgentImageLibraryService.discardPending accepts only the uncommitted install receipt minted after an exclusive install; discard for an id first checks image protections and resolves one root" },
  "daemon/src/adapters/node-bundle-files.ts|NodeBundleFileWriter.removeTree|path": { count: 1, why: "the bundle context's one recursive delete, which decides nothing (port invariant): its two callers in bundle-source-resolver.ts prove the target first. cleanup calls it only after refuseUnlessMade proves the path is an extraction directory that resolver made with mkdtemp, still the same directory (device and inode); materialize removes an explicitly requested stopped-team replacement, each rel from walking the extracted bundle (directory entries, no '..'), after every original is copied to a fresh mkdtemp backup" },
  "daemon/src/adapters/node-context-pack-shelf.ts|NodeContextPackShelf.placePack|dir": { count: 1, why: "the pack directory is created by an exclusive mkdirSync in this call (`created`) and removed only when that placement failed" },
  "daemon/src/adapters/node-context-pack-shelf.ts|NodeContextPackShelf.removePack|dir": { count: 1, why: JIM_WORKSPACE },
  "daemon/src/adapters/node-edg-process-executor.ts|<anonymous>|program": { count: 1, why: "EDG P3c (workspaces-q0ygw.3.5) runs an operator-allowlisted resolved realpath argv[0] with shell: false, detached: true, and stripped env after exec-time TOCTOU provenance, policy, and executable re-verification; the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/skill-catalog-tree-reads.ts|removeTree|path": { count: 1, why: "the projection file port's removeTree (workspaces-je62; moved from domain/skill/skill-catalog.ts with projectionFileOpsFrom, workspaces-iqdj; the reconcile used to delete here directly): the reconcile hands it only paths this call made: the mkdtemp staging root, and in the rollback each action.target that this call wrote (its original moved to the staging root first and is restored from that backup)" },
  // child_process sites whose command word is not a literal, or child_process functions used as values (CoS rulings 1-2, 2026-11-19)
  "cli/src/adapters/edg-process-executor.ts|<anonymous>|program": { count: 1, why: "EDG runs an operator-declared argv (Jim Q1: any program, argv only); the command word is a variable, so it is listed (CoS ruling 2)" },
  "cli/src/ask-wake.ts|<anonymous>|cmd": { count: 1, why: "runs the wake command buildWakeCommand makes (`codex exec resume ...` or `claude -p --resume ...`); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/bin-wrapper.ts|canLoadInstalledNative|node": { count: 1, why: "re-runs or probes the CLI under a node binary it found; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/bin-wrapper.ts|maybeReexecWithSiblingNode|preferredNode": { count: 1, why: "re-runs or probes the CLI under a node binary it found; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/commands/daemon.ts|readProcessState|execFileSync": { count: 1, why: "node:child_process execFileSync handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/commands/daemon.ts|spawn|cmd": { count: 1, why: "the daemon command's spawn port: starts the daemon process it is given; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/commands/doctor.ts|exec|c": { count: 2, why: "the doctor's exec port: runs the check command lines doctor builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/commands/doctor.ts|probeNativeSqliteForReal|spawnSync": { count: 1, why: "node:child_process spawnSync handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/commands/human.ts|realRun|command": { count: 1, why: "the human verb's run port; its one call is `rig-here kernel`; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/commands/preflight.ts|<anonymous>|c": { count: 1, why: "the preflight exec port: runs the check command lines preflight builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/commands/preflight.ts|<anonymous>|execSync": { count: 1, why: "node:child_process execSync handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/commands/rsi.ts|realRun|command": { count: 1, why: "the rsi verb's run port; its one call is `rig-here rsi`; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/commands/setup.ts|exec|cmd": { count: 1, why: "the setup exec port: runs the check and install command lines setup builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/commands/start.ts|<anonymous>|cmd": { count: 1, why: "the start command's exec port: runs the probe command lines start builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/commands/start.ts|action(callback)|execSync": { count: 1, why: "node:child_process execSync handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/commands/ui.ts|exec|execFile": { count: 2, why: "node:child_process execFile handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/cross-host-executor.ts|runCrossHostCommand|nodeSpawn": { count: 1, why: "node:child_process nodeSpawn handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/daemon-auto-start.ts|<anonymous>|cmd": { count: 1, why: "the auto-start exec port: runs the probe command lines it builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/daemon-auto-start.ts|prepareDaemonAutoStart|execSync": { count: 1, why: "node:child_process execSync handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/lib/bundle-source.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified at module scope; used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/lib/file-transfer.ts|runFileCopy|nodeSpawn": { count: 1, why: "node:child_process nodeSpawn handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/node-runtime-gate.ts|openNativeDatabase|spawnSync": { count: 1, why: "node:child_process spawnSync handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/shared-tui.ts|<anonymous>|hc": { count: 2, why: "runs the hc binary (hc ls, hc attach) found on PATH; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/system-preflight.ts|quietPreflightExec|cmd": { count: 1, why: "the system preflight's exec: runs the check command lines it builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/terminal-columns.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified at module scope; used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/tmux-health.ts|probeHcInstallAsync|`hc ${HC_VERSION_ARGS.join(\" \")}`": { count: 1, why: "the install probe's injected exec, called with `hc --version` only (HC_VERSION_ARGS, checked at load against HC_CORE_AUTOSTART); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/tmux-health.ts|probeHcInstall|`hc ${HC_VERSION_ARGS.join(\" \")}`": { count: 1, why: "the install probe's injected exec, called with `hc --version` only (HC_VERSION_ARGS, checked at load against HC_CORE_AUTOSTART); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/bounded-probe-exec.ts|<anonymous>|cmd": { count: 1, why: "the bounded probe runner: runs the probe command line it is given, in its own process group, under a time limit; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/codex-resume.ts|<anonymous>|execSync": { count: 1, why: "node:child_process execSync handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/adapters/codex-resume.ts|runSyncSite(callback)|cmd": { count: 1, why: "runs the codex version / resume probe command line it builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/codex-runtime-adapter.ts|defaultProfilePreflight|execSync": { count: 1, why: "node:child_process execSync handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/adapters/codex-runtime-adapter.ts|runSyncSite(callback)|cmd": { count: 1, why: "runs the codex profile preflight command line it builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/command-seat-tasks.ts|runBounded|spawn": { count: 1, why: "node:child_process spawn handed on (`options.spawnFn ?? spawn`, the test seam); it runs the host's configured seat_tasks.command argv, without a shell, in its own process group, and deletes nothing; used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/adapters/hc-core-watch.ts|<anonymous>|file": { count: 1, why: "runFile: `<hc> server start` with the configured hc path, or `systemd-run --user --scope ... -- <hc> server start` with the systemd-run found on PATH (workspaces-cn79); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/hc-runtime-requirements.ts|probeCodexVersion(callback)|execFile": { count: 1, why: "node:child_process execFile handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/adapters/mcp-tool-filter-proxy.ts|runMcpToolFilterProxy|verifiedBin": { count: 1, why: "spawns ONLY the declared stdio MCP server binary after verifying its realpath, regular-executable stat, and exact pinned SHA-256 digest (argv only, shell: false, deletes nothing); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/native-inbox-os.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified at module scope; used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/adapters/pi-runner.ts|run|file": { count: 1, why: "runs the pi runtime command (its launch, a capability probe, `--version`); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/pre-tool-use-seat-guard.ts|<anonymous>|program": { count: 1, why: "NodeBridgeRunner runs node (process.execPath) on the shipped agy-pre-tool-use-guard.mjs bridge, which runs the operator-configured policies.edg.pre_tool_use_guard argv (shell false, bounded, output capped); its command word is not a literal, so it is listed (CoS ruling 2, workspaces-vqugr)" },
  "daemon/src/adapters/preflight-exec.ts|<module>|exec": { count: 1, why: "node:child_process exec promisified at module scope; used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/adapters/seat-runtime-probe.ts|<anonymous>|file": { count: 1, why: "runs a seat runtime's resolved executable with `--version`; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/seat-runtime-probe.ts|<anonymous>|resolved.path": { count: 1, why: "runs a seat runtime's resolved executable with `--version`; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/tmux-exec.ts|<module>|exec": { count: 1, why: "node:child_process exec promisified at module scope; used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/adapters/tmux-exec.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified at module scope; used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/adapters/node-requirements-probe.ts|<anonymous>|command": { count: 1, why: "the requirements probe adapter runs the registry-built command -v or brew list --versions probe, with the requirement name shell-quoted; the command parameter is variable at this wrapper (CoS ruling 2)" },
  "daemon/src/adapters/node-preflight-exec.ts|runSyncSite(callback)|cmd": { count: 1, why: "runs the runtime version probe command lines the bootstrap builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/node-cli-probe.ts|<anonymous>|request.executable": { count: 1, why: "runs the managed claude executable with `--help`; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/node-codex-profile-probe.ts|<anonymous>|buildCodexProfileProbeCommand(profile)": { count: 1, why: "runs the codex profile check command line it builds (`codex -p <profile> mcp list`); its command word is not a literal, so it is listed (CoS ruling 2; relocated from domain/provider/codex/codex-profile-preflight.ts in workspaces-43k2.87)" },
  "daemon/src/adapters/node-skill-mirror-drift.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified at module scope to run scripts/mirror-skills.mjs checkModeAbsolute read-only; used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/adapters/node-workspace-repository.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified at module scope (the execution view's bounded git reads); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/adapters/node-worktree-inventory.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified at module scope (the worktree sweep's bounded, read-only git reads: rev-parse, worktree list, status); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/adapters/node-auth-status-command.ts|<module>|exec": { count: 1, why: "node:child_process exec handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/adapters/node-process-executable.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified at module scope; used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/adapters/claude-agents-listing.ts|<anonymous>|file": { count: 1, why: "runs the claude executable with `agents --json` (read-only, an allowlisted environment, a timeout); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/claude-agents-listing.ts|list|options.binary": { count: 1, why: "the same call as seen from list(): the executable is the composition root's programOfNative(\"claude-code\"), not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/code-mode-executor.ts|<anonymous>|binary": { count: 1, why: "runs policy-validated read-only git (C1/C2 host config overrides + secret denylist) or read-only rig (C5 closed 7-verb allowlist) with shell: false, stripped env, and bounded timeout; deletes nothing; its command word is a parameter, so it is listed (CoS ruling 2, workspaces-q0ygw.5)" },
  "daemon/src/adapters/code-mode-executor.ts|<anonymous>|this.nodeBinary": { count: 1, why: "runs the bundled code-mode-worker.cjs under Node --disallow-code-generation-from-strings --permission (C3: fs-read worker script only, zero workspace-read/write/child/worker/addons), shell: false, stripped env, detached process group; deletes nothing; its command word is not a literal, so it is listed (CoS ruling 2, workspaces-q0ygw.5)" },
  "daemon/src/adapters/node-claude-auth-status.ts|<anonymous>|file": { count: 1, why: "runs the claude executable with `auth status --json`; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/node-login-home-status-probe.ts|<anonymous>|command": { count: 1, why: "runs programOfNative(nativeRuntime) (`claude auth status` or `codex login status`, stdio: \"ignore\", bounded timeout, deletes nothing); its command word is not a literal, so it is listed (CoS ruling 2, workspaces-fuenh)" },
  "daemon/src/domain/rigspec-preflight.ts|piVersionWarning|command": { count: 1, why: "runs a runtime's own command (RUNTIME_COMMANDS) to read its version; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/herdr-app-cli.ts|<anonymous>|file": { count: 1, why: "runs the herdr app binary (ls, do <command>); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/herdr-app-cli.ts|run|binary": { count: 1, why: "runs the herdr app binary (ls, do <command>); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/herdr-app-cli.ts|layout|binary": { count: 1, why: "runs the herdr app binary (ls for the layout, do <command>); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/node-cli-probe.ts|runSyncSite(callback)|`command -v ${bin}`": { count: 1, why: "runs `command -v <bin>` to find a binary; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/routes/rigspec.ts|post(callback)|execSync": { count: 1, why: "node:child_process execSync handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/routes/rigspec.ts|runSyncSite(callback)|cmd": { count: 1, why: "runs the runtime version probe command lines the route builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/node-history-query-search.ts|<anonymous>|cmd": { count: 1, why: "the transcript search adapter executes its chosen backend; the command parameter is variable at this wrapper, so it is listed (CoS ruling 2)" },
  "tui/src/main.ts|<anonymous>|cliExecutable": { count: 3, why: "runs the rig CLI's own executable (config get, crash-cart, daemon start); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "tui/src/main.ts|performCrashCart|cliExecutable": { count: 1, why: "runs the rig CLI's own executable (config get, crash-cart, daemon start); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "tui/src/specs/launch.ts|<anonymous>|command.executable": { count: 1, why: "runs the spec launch's executable (the rig CLI) with the launch arguments; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "tui/src/terminals/open-window.ts|openTerminalInWindow|execFile": { count: 1, why: "node:child_process execFile handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
};

/** Non-recursive forced deletes in the test trees, by file (a single file, or a literal `rm -f` of one). */
const SINGLE_TESTS: Record<string, number> = {
  "cli/test/hc-core-probe.real.test.ts": 1,
  "cli/test/hc-health.test.ts": 1,
  "cli/test/health.test.ts": 1,
  "cli/test/node-launchd-daemon.test.ts": 1, // Removes the fake launchctl file created in this test's private temporary directory.
  "cli/test/queue-write-receipt.test.ts": 1,
  "cli/test/routing-registry-reads.test.ts": 1,
  "daemon/test/agent-ref-guard-census.test.ts": 1,
  "daemon/test/codex-shared-config-guard-census.test.ts": 1,
  "daemon/test/compaction-drain-readiness.test.ts": 4,
  "daemon/test/compaction-lease-hold.test.ts": 1,
  "daemon/test/hc-core-start-failure-surface.test.ts": 1,
  "daemon/test/hc-core-start-guard.test.ts": 1,
  "daemon/test/hc-core-systemd-scope.test.ts": 5,
  "daemon/test/hc-held-sends.test.ts": 1,   // the fake core's one socket file (workspaces-xquh), removed with rmSync(file, { force: true })
  "daemon/test/hc-input.real.test.ts": 1,
  "daemon/test/helpers/fake-claude-usage.ts": 1,
  "daemon/test/host-readiness.real.test.ts": 1,
  "daemon/test/node-launcher.test.ts": 2,
  "daemon/test/of88-pi-send-readiness.test.ts": 1,
  "daemon/test/queue-transactional-closure.test.ts": 2,
  "daemon/test/refocus-context-ref.test.ts": 1,
  "daemon/test/restore-check-own-row-agreement.test.ts": 1,
  "daemon/test/restore-check-routes.test.ts": 1,
  "daemon/test/rig-add-culture-guard.test.ts": 2,
  "daemon/test/rig-body-guard.test.ts": 1,
  "daemon/test/rig-repository-construction-census.test.ts": 2, // Removes probe-constructor.ts (F1 pin) and b.ts (R2-2 pin), each a single file this test itself wrote into its own mkdtemp dir.
  "daemon/test/scenario-tui-action.test.ts": 1,
  "daemon/test/scenario-tui-view.test.ts": 1,
  "daemon/test/scope-audit-parity-census.test.ts": 4,
  "daemon/test/seat-gate-runner.test.ts": 1,
  "daemon/test/test-port-claims-census.test.ts": 6, // Three more single-file cleanups for the private race and stranded-gate fixtures.
  "tui/test/socket-collision.test.ts": 3,
};

/** Test-tree recursive deletes the parser cannot prove, by `<file>|<enclosing function>|<target>`: how many, and why each deletes only its own. */
const LISTED_TESTS: Record<string, { count: number; why: string }> = {
  "daemon/test/startup.test.ts|it(callback)|releases": { count: 1, why: "The test verifies OPENRIG_HOME has the hermetic fixture prefix and marker and that os.homedir is its user-home sibling before creating and removing its .agents-release child." },
  "cli/test/bundle-configuration.test.ts|afterEach(callback)|dir": { count: 1, why: "rigDir and privateTmp are this file's mkdtemp roots; staged holds stageConfiguration's stagingDir (makeOwnedTemp)" },
  "cli/test/codex-auth-leakhunt.test.ts|it(callback)|p.profileDir": { count: 1, why: "<home>/auth-profiles, home a mkdtemp root of this file, read back through resolveCodexHome" },
  "cli/test/daemon-lifecycle.test.ts|it(callback)|path.join(OPENRIG_DIR, name)": { count: 1, why: "an entry the test itself added to OPENRIG_DIR (not there before it ran); OPENRIG_DIR is OPENRIG_HOME, and OPENRIG_HOME is this file's fixture home: hermetic-env.setup.ts makes it with mkdtemp (and marks it .openrig-fixture) before any module captures it" },
  "cli/test/doctor-executor.test.ts|afterEach(callback)|fixture.home": { count: 1, why: "fixture.home is set to a mkdtemp root in beforeEach; it lives on a vi.hoisted object the parser does not follow" },
  "cli/test/down-folder.test.ts|it(callback)|path.join(real.folder, \".workspaces\", \"exec-cos\")": { count: 1, why: "inside a project() folder, which is under root = realpath(mkdtemp) of this file" },
  "cli/test/n2rl-destroy-live-db.test.ts|removePath|p": { count: 2, why: "executeDestroy's removePath port, given only the plan's targets: the state root and the external database, both inside this file's mkdtemp root; executeDestroy refuses a target that is the root, the home directory or an ancestor of it before it calls the port (unsafeDestroyTarget) (workspaces-n2rl, s4jl)" },
  "cli/test/t90u-destroy-other-live-db.test.ts|removePath|path": { count: 3, why: "Each removePath fake refuses any path other than stateRoot, which each test derives inside its own mkdtemp root (workspaces-t90u)" },
  "cli/test/s4jl-destroy-ownership.test.ts|afterEach(callback)|root": { count: 1, why: "roots holds only the mkdtemp roots this file's layout() and its no-database row made (workspaces-s4jl)" },
  "cli/test/s4jl-destroy-ownership.test.ts|removePath|p": { count: 1, why: "executeDestroy's removePath port, given only the plan's targets: the state root and the external database, both inside this file's mkdtemp root; executeDestroy refuses a target that is the root, the home directory or an ancestor of it before it calls the port (unsafeDestroyTarget) (workspaces-s4jl)" },
  "cli/test/s4jl-destroy-ownership.test.ts|startDaemonThen(callback)|path": { count: 1, why: "the race row's removePath port, run inside the hook: executeDestroy's removePath port, given only the plan's targets: the state root and the external database, both inside this file's mkdtemp root; executeDestroy refuses a target that is the root, the home directory or an ancestor of it before it calls the port (unsafeDestroyTarget) (workspaces-s4jl)" },
  "cli/test/scope-convention-scaffold.test.ts|it(callback)|canonPath": { count: 1, why: "a file in the mission folder the CLI reports, inside this test's mktemp() substrate" },
  "cli/test/scope-convention-scaffold.test.ts|it(callback)|successorPath": { count: 1, why: "a file in the mission folder the CLI reports, inside this test's mktemp() substrate" },
  "cli/test/worktree-sweep.test.ts|it(callback)|p": { count: 1, why: "a worktree the fixture's addWorktree made under root = realpath(mkdtemp) of this file" },
  "daemon/test/daemon-entrypoint-hermetic-env.test.ts|afterEach(callback)|d": { count: 1, why: "tempDirs holds only the mkdtemp dirs this file's tmp() helper made" },
  "daemon/test/git-worktree-shim-startup.test.ts|afterEach(callback)|rigBin": { count: 1, why: "<OPENRIG_HOME>/rig-bin; OPENRIG_HOME is this file's fixture home: hermetic-env.setup.ts makes it with mkdtemp (and marks it .openrig-fixture) before any module captures it" },
  "daemon/test/git-worktree-shim-startup.test.ts|beforeEach(callback)|rigBin": { count: 1, why: "<OPENRIG_HOME>/rig-bin; OPENRIG_HOME is this file's fixture home: hermetic-env.setup.ts makes it with mkdtemp (and marks it .openrig-fixture) before any module captures it" },
  "daemon/test/hc-attach.test.ts|afterEach(callback)|dir": { count: 1, why: "track(dir, server) records each mkdtemp dir this file's tests made" },
  "daemon/test/hc-private-core-start-budget-census.test.ts|afterEach(callback)|core.root": { count: 1, why: "the PrivateCore's own mkdtemp root" },
  "daemon/test/hc-test-isolation-census.test.ts|it(callback)|dirname(base)": { count: 3, why: "base = join(mkdtemp(...), \"x\".repeat(N)): its parent is that mkdtemp dir" },
  "daemon/test/hc-tripwire-probe.opt-in.ts|it(callback)|registry": { count: 1, why: "opt-in probe, run only by its parent test as a child with its own scratch registry in the env; never in the suite" },
  "daemon/test/hc-tripwire-probe.opt-in.ts|it(callback)|root": { count: 1, why: "opt-in probe: a root it made under the parent's scratch base (OPENRIG_HC_TRIPWIRE_PROBE_BASE); never in the suite" },
  "daemon/test/health-diagnosis.test.ts|it(callback)|evidence": { count: 1, why: "the checkpoint's evidence file, under <home>/workspace with home a mkdtemp root of this file" },
  "daemon/test/helpers/daemon-entrypoint.ts|killIfRunning|userHome": { count: 1, why: "<home>-user-home, derived from the daemon home this harness is given (the caller's temp home), and written only by the test daemon" },
  "daemon/test/helpers/daemon-entrypoint.ts|once(callback)|must(env[\"HOME\"])": { count: 1, why: "HOME in testDaemonEnv is that same <home>-user-home path (testDaemonUserHome)" },
  "daemon/test/helpers/trusted-run-root.ts|removeTrustedRunRoots|root": { count: 1, why: "sweeps only names <prefix><pid>-XXXXXX of this process (checked by a regex), never another run's" },
  "daemon/test/helpers/usage-hosts-harness.ts|UsageHost.close|this.home": { count: 1, why: "the mkdtemp home this harness made for the host it started" },
  "daemon/test/host-readiness.real.test.ts|removeDir|p": { count: 2, why: "host-readiness removes only the directory its makeResultDir (mkdtemp, the same io object) made" },
  "daemon/test/of286-model-error-loop-wiring.test.ts|it(callback)|join(OPENRIG_HOME, \"state\", s.root, s.session)": { count: 1, why: "a seat's state folder under the fixture home; OPENRIG_HOME is this file's fixture home: hermetic-env.setup.ts makes it with mkdtemp (and marks it .openrig-fixture) before any module captures it" },
  "daemon/test/orphan-reaper-hc-core.test.ts|it(callback)|core.hc": { count: 1, why: "spawns the stand-in hc standInCore wrote into its own private root (mkdtemp); called as `server stop` for that core it only SIGKILLs the pids the fixture recorded, each re-checked for the core's exact XDG_RUNTIME_DIR entry: it deletes nothing. Its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/test/orphan-reaper.test.ts|push(callback)|hcRoot": { count: 1, why: "the hc root the test's own child (fixtures/scenario-daemon-orphan-child.ts) made and printed as READY <root> <hcRoot> <pid>" },
  "daemon/test/orphan-reaper.test.ts|push(callback)|root": { count: 2, why: "the scenario pipeline's own mkdtemp scaffold root, or the root the test's child printed" },
  "daemon/test/pi-transport-recovery.test.ts|afterEach(callback)|running.temp": { count: 1, why: "the mkdtemp dir this file's start() made for the running child" },
  "daemon/test/private-core-owner-death.real.test.ts|sweep|meta.root": { count: 1, why: "the private core root the test's worker made and wrote to its meta file" },
  "daemon/test/process-table-census.test.ts|it(callback)|big": { count: 1, why: "a stand-in ps script this file wrote into its own mkdtemp directory, run through spawnSync's default buffer as the control; the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/progress-review-done-coherence.test.ts|it(callback)|join(sliceDir(), \"proof\")": { count: 2, why: "inside slicesRoot = <cleanupRoot>/slices, cleanupRoot a mkdtemp root of this file" },
  "daemon/test/proof-project-scope.test.ts|breakIt|f.alpha.missions": { count: 1, why: "inside the fixture() workspace, a mkdtemp root of this file (deliberately broken)" },
  "daemon/test/proof-project-scope.test.ts|breakIt|f.workspace ? join(f.workspace, \"alpha\") : \"\"": { count: 1, why: "inside the fixture() workspace, a mkdtemp root of this file (deliberately broken)" },
  "daemon/test/proof-source-watcher-evidence.test.ts|it(callback)|path.join(tree, `d${i}`)": { count: 1, why: "tree = <h.root>/churn, h.root a mkdtemp root of this file" },
  "daemon/test/restore-check-plan-seat-cwd.test.ts|downedWith|path.join(project, \".workspaces\")": { count: 1, why: "inside <h.root>/<project>, h.root = realpath(mkdtemp) of createRestoreHarness" },
  "daemon/test/restore-check-plan-seat-cwd.test.ts|it(callback)|project": { count: 1, why: "<h.root>/<project>, h.root = realpath(mkdtemp) of createRestoreHarness" },
  "daemon/test/replace-file.test.ts|afterEach(callback)|root": { count: 1, why: "root = fs.mkdtempSync(...) in beforeEach; it is listed because this file spies on fs.mkdtempSync (the spy only throws, so it never yields a path), and a mock, spy or write of a provenance function makes it unprovable in that file (verify-sec, part 2 second review F1)" },
  "daemon/test/s4jl-private-daemon-destroy.test.ts|removePath|p": { count: 1, why: "executeDestroy's removePath port, given only the plan's targets: the state root and the external database, both inside this file's mkdtemp root; executeDestroy refuses a target that is the root, the home directory or an ancestor of it before it calls the port (unsafeDestroyTarget) (workspaces-s4jl)" },
  "daemon/test/test-tmux-no-user-config-census.test.ts|it(callback)|TMUX_BIN": { count: 1, why: "the real tmux binary, found with command -v: the client-only row runs `tmux -S <socket> kill-server` on a socket under its own scaffold root where no server runs, to measure that it starts none; tmux deletes nothing. Its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/test/test-tmux-no-user-config-census.test.ts|it(callback)|bin": { count: 2, why: "the real tmux binary, found with command -v and held in a variable: row C's positive control starts, reads and stops a server on a private socket under its own scaffold root, with the scaffold's HOME; tmux deletes nothing. Its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/test/test-tmux-no-user-config-census.test.ts|it(callback)|wrapper": { count: 2, why: "the scaffold's own tmux wrapper (<scaffold root>/bin/tmux), held in a variable: row C starts, reads and stops a server through it on the scaffold's private socket; tmux deletes nothing. Its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/test/test-tmux-no-user-config-census.test.ts|push(callback)|bin": { count: 1, why: "the real tmux binary, found with command -v and held in a variable: row C's positive control starts, reads and stops a server on a private socket under its own scaffold root, with the scaffold's HOME; tmux deletes nothing. Its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/test/test-tmux-no-user-config-census.test.ts|push(callback)|wrapper": { count: 1, why: "the scaffold's own tmux wrapper (<scaffold root>/bin/tmux), held in a variable: row C starts, reads and stops a server through it on the scaffold's private socket; tmux deletes nothing. Its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/test/runtime-probe-bound.test.ts|it(callback)|script": { count: 1, why: "spawns the spawner script the row wrote into its own fixtureDir (mkTemp); it only starts self-ending shell loops that sleep and name that directory: it deletes nothing. Its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/test/runtime-probe-bound.test.ts|it(callback)|path.join(fake.dir, \"hangy\")": { count: 1, why: "spawns the fake runtime fakeRuntime wrote into its own fixtureDir (mkTemp); the script only records its pid, starts a sleeping child and appends to its log: it deletes nothing. Its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/test/rig-spec-source-cli.integration.test.ts|afterAll(callback)|ctx.base": { count: 1, why: "makeTrustedBase (helpers/trusted-scaffold.ts) returns a mkdtemp dir" },
  "daemon/test/runner-interrupt-orphans.real.test.ts|afterEach(callback)|row.root": { count: 1, why: "the private core root the test's runner made and reported in its meta file" },
  "daemon/test/runner-interrupt-orphans.real.test.ts|afterEach(callback)|row.scratch": { count: 1, why: "the mkdtemp scratch dir this file made for the row" },
  "daemon/test/seat-plugin-copy-prune.test.ts|it(callback)|path.join(w.seatPlugin, \"hooks\")": { count: 1, why: "inside the world() fixture, under a mkdtemp root of this file" },
  "daemon/test/slice-indexer.test.ts|afterEach(callback)|cleanup": { count: 1, why: "dirname(slicesRoot) with slicesRoot = <mkdtemp base>/slices" },
  "cli/test/scope-commands.test.ts|afterEach(callback)|env.root": { count: 1, why: "env = seedSubstrate(), whose root is mktemp() (mkdtemp); the parser does not trace a field of an object that is handed to other code (fail closed, verify-sec F1)" },
  "cli/test/scope-progress.test.ts|afterEach(callback)|env.root": { count: 2, why: "env = seedSubstrate(), whose root is mktemp() (mkdtemp); the parser does not trace a field of an object that is handed to other code (fail closed, verify-sec F1)" },
  "daemon/test/bootstrap-bundle.integration.test.ts|it(callback)|source": { count: 1, why: "<scaffold.root>/author, the scaffold made by prepareHermeticEnv (mkdtemp, helpers/hermetic-env.ts)" },
  "daemon/test/delivery-review.real.test.ts|it(callback)|[\"-f\", pi.compacting]": { count: 1, why: "/bin/rm -f of one marker file the test wrote (not recursive); its operand is computed, so the fail-closed census counts it" },
  "daemon/test/message-pump-census.real.test.ts|it(callback)|[\"-f\", join(s.dir, \"compacting\")]": { count: 1, why: "rm -f of one marker file inside the seat's dir (not recursive); its operand is computed, so the fail-closed census counts it" },
  "daemon/test/p34-terminal-closing-writers.test.ts|afterEach(callback)|h.tmp": { count: 4, why: "h.tmp is the harness's mkdtemp dir; the parser does not trace a field of an object that is handed to other code (fail closed, verify-sec F1)" },
  "daemon/test/plugin-vendor-projection-drift.test.ts|it(callback)|agentsHome": { count: 1, why: "<host.home>/.agents, host.home inside driftedHost()'s mkTemp root (temp-roots.ts, mkdtemp)" },
  "daemon/test/plugin-vendor-projection-drift.test.ts|it(callback)|nodePath.join(agentsRoot, \"openrig-skills\")": { count: 1, why: "inside <host.home>/.agents/skills, host.home inside driftedHost()'s mkTemp root (mkdtemp)" },
  "daemon/test/restore-check-plan-seat-cwd.test.ts|goneFolder|h.workdir": { count: 1, why: "h.workdir = <h.root>/work, h.root = realpath(mkdtemp) of createRestoreHarness; the parser does not trace a field of an object that is handed to other code (fail closed, verify-sec F1)" },
  "daemon/test/restore-check-plan-seat-cwd.test.ts|it(callback)|h.workdir": { count: 3, why: "h.workdir = <h.root>/work, h.root = realpath(mkdtemp) of createRestoreHarness; the parser does not trace a field of an object that is handed to other code (fail closed, verify-sec F1)" },
  "daemon/test/restore-check-plan-seat-cwd.test.ts|noLiveCwd|h.workdir": { count: 1, why: "h.workdir = <h.root>/work, h.root = realpath(mkdtemp) of createRestoreHarness; the parser does not trace a field of an object that is handed to other code (fail closed, verify-sec F1)" },
  "daemon/test/review-freeze.test.ts|afterEach(callback)|ws.root": { count: 1, why: "ws = makeFixtureWorkspace(), whose root is mkdtemp (review-fixtures.ts); the parser does not trace a field of an object that is handed to other code (fail closed, verify-sec F1)" },
  "daemon/test/review-routes.test.ts|afterEach(callback)|ws.root": { count: 1, why: "ws = makeFixtureWorkspace(), whose root is mkdtemp (review-fixtures.ts); the parser does not trace a field of an object that is handed to other code (fail closed, verify-sec F1)" },
  "daemon/test/review-routes.test.ts|it(callback)|ws.root": { count: 1, why: "ws = makeFixtureWorkspace(), whose root is mkdtemp (review-fixtures.ts); the parser does not trace a field of an object that is handed to other code (fail closed, verify-sec F1)" },
  "daemon/test/scope-approve.test.ts|it(callback)|ws.root": { count: 1, why: "ws = makeFixtureWorkspace(), whose root is mkdtemp (review-fixtures.ts); the parser does not trace a field of an object that is handed to other code (fail closed, verify-sec F1)" },
  // child_process sites whose command word is not readable, or child_process / fs functions reached another way (CoS rulings 1-2)
  "cli/test/b8-probe-honesty.test.ts|it(callback)|execFileSync": { count: 1, why: "execFileSync destructured from a dynamic import of node:child_process; listed (CoS ruling 1)" },
  "cli/test/chatroom-hc-core.real.test.ts|afterAll(callback)|HC": { count: 1, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "cli/test/chatroom-hc-core.real.test.ts|it(callback)|HC": { count: 6, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "cli/test/destroy-enumeration-failure.real.test.ts|afterAll(callback)|HC": { count: 1, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "cli/test/destroy-hc.real.test.ts|afterAll(callback)|HC": { count: 1, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "cli/test/hc-core-probe.real.test.ts|afterAll(callback)|HC": { count: 1, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "cli/test/hc-core-probe.real.test.ts|it(callback)|HC": { count: 3, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "cli/test/hc-health.real.test.ts|afterAll(callback)|HC": { count: 1, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "cli/test/hc-health.real.test.ts|it(callback)|HC": { count: 3, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "cli/test/host-bindings.test.ts|it(callback)|spawn": { count: 1, why: "spawn destructured from a dynamic import of node:child_process; listed (CoS ruling 1)" },
  "cli/test/package-working-directory.test.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified or handed on; its later calls are not traced, so it is listed (CoS ruling 1)" },
  "cli/test/roster.test.ts|call(callback)|execFile": { count: 1, why: "node:child_process execFile promisified or handed on; its later calls are not traced, so it is listed (CoS ruling 1)" },
  "cli/test/scope-commands.test.ts|publicScope|execFile": { count: 1, why: "node:child_process execFile promisified or handed on; its later calls are not traced, so it is listed (CoS ruling 1)" },
  "cli/test/scope-slice-claims.test.ts|create|execFile": { count: 1, why: "node:child_process execFile promisified or handed on; its later calls are not traced, so it is listed (CoS ruling 1)" },
  "cli/test/shared-tui.real.test.ts|afterAll(callback)|HC": { count: 1, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "cli/test/shared-tui.real.test.ts|beforeAll(callback)|HC": { count: 2, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "cli/test/specs.test.ts|it(callback)|rmSync": { count: 2, why: "rmSync destructured from a dynamic import of node:fs; listed (CoS ruling 1)" },
  "daemon/test/claude-compaction-enforcer.test.ts|it(callback)|rmSync": { count: 2, why: "rmSync destructured from a dynamic import of node:fs; listed (CoS ruling 1)" },
  "daemon/test/claude-interactive-launch.test.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified or handed on; its later calls are not traced, so it is listed (CoS ruling 1)" },
  "daemon/test/codex-selected-home.test.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified or handed on; its later calls are not traced, so it is listed (CoS ruling 1)" },
  "daemon/test/codex-socket-launch-adapter.test.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified or handed on; its later calls are not traced, so it is listed (CoS ruling 1)" },
  "daemon/test/compose-zero-tail-native.test.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified or handed on; its later calls are not traced, so it is listed (CoS ruling 1)" },
  "daemon/test/daemon-shutdown.test.ts|it(callback)|execFile": { count: 1, why: "node:child_process execFile promisified or handed on; its later calls are not traced, so it is listed (CoS ruling 1)" },
  "daemon/test/git-worktree-shim.test.ts|adminDir|path.join(gitDir, \"git\")": { count: 1, why: "the real git binary (<realGitDir()>/git); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/git-worktree-shim.test.ts|it(callback)|git": { count: 19, why: "the real git binary (<realGitDir()>/git); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/git-worktree-shim.test.ts|it(callback)|path.join(gitDir, \"git\")": { count: 4, why: "the real git binary (<realGitDir()>/git); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/git-worktree-shim.test.ts|mainAndLinked|git": { count: 3, why: "the real git binary (<realGitDir()>/git); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/git-worktree-shim.test.ts|realRepo|git": { count: 2, why: "the real git binary (<realGitDir()>/git); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/git-worktree-shim.test.ts|repoAt|git": { count: 6, why: "the real git binary (<realGitDir()>/git); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/git-worktree-shim.test.ts|trees|git": { count: 1, why: "the real git binary (<realGitDir()>/git); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/hc-client.real.test.ts|afterAll(callback)|HC": { count: 1, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/hc-connect-core.real.test.ts|beforeAll(callback)|HC": { count: 1, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/hc-host.real.test.ts|afterAll(callback)|HC": { count: 1, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/hc-host.real.test.ts|it(callback)|HC": { count: 1, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/hc-input.real.test.ts|afterAll(callback)|HC": { count: 1, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/hc-placement.real.test.ts|afterAll(callback)|HC": { count: 1, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/hc-private-core.ts|PrivateCore.stop|this.hc": { count: 1, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/hc-runtime-requirements.real.test.ts|afterAll(callback)|HC": { count: 1, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/hc-scratch.test.ts|it(callback)|must(HC)": { count: 2, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/helpers/hc-private-core.ts|PrivateCore.stop|HC": { count: 1, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/herdr-app-provider.test.ts|call(callback)|answer": { count: 1, why: "a local stub named exec that returns a canned answer, not child_process; a bare spawn name counts (fail closed)" },
  "daemon/test/herdr-app-provider.test.ts|readRaw|{ code: 0, stdout, stderr: \"\" }": { count: 1, why: "a local stub named exec that returns a canned answer, not child_process; a bare spawn name counts (fail closed)" },
  "daemon/test/herdr-app-provider.test.ts|call(callback)|{ code: 0, stdout, stderr: \"\" }": { count: 2, why: "a local stub named exec that returns a canned answer, not child_process; a bare spawn name counts (fail closed)" },
  "daemon/test/herdr-app-provider.test.ts|read|{ code: 0, stdout: JSON.stringify(w), stderr: \"\" }": { count: 1, why: "a local stub named exec that returns a canned answer, not child_process; a bare spawn name counts (fail closed)" },
  "daemon/test/herdr-app-provider.test.ts|it(callback)|{ code: 0, stdout: \"garbage\", stderr: \"\" }": { count: 1, why: "a local stub named exec that returns a canned answer, not child_process; a bare spawn name counts (fail closed)" },
  "daemon/test/herdr-app-provider.test.ts|it(callback)|{ code: 0, stdout: '{\"error\":\"x\"}', stderr: \"\" }": { count: 1, why: "a local stub named exec that returns a canned answer, not child_process; a bare spawn name counts (fail closed)" },
  "daemon/test/herdr-app-provider.test.ts|it(callback)|{ code: 0, stdout: '{\"pane\":\"p2\"}', stderr: \"\" }": { count: 1, why: "a local stub named exec that returns a canned answer, not child_process; a bare spawn name counts (fail closed)" },
  "daemon/test/herdr-app-provider.test.ts|it(callback)|{ code: 0, stdout: '{\"spaces\":[]}', stderr: \"\" }": { count: 1, why: "a local stub named exec that returns a canned answer, not child_process; a bare spawn name counts (fail closed)" },
  "daemon/test/herdr-app-provider.test.ts|it(callback)|{ code: 1, stdout: \"\", stderr: \"\" }": { count: 1, why: "a local stub named exec that returns a canned answer, not child_process; a bare spawn name counts (fail closed)" },
  "daemon/test/herdr-app-provider.test.ts|it(callback)|{ code: 1, stdout: \"\", stderr: \"boom\" }": { count: 1, why: "a local stub named exec that returns a canned answer, not child_process; a bare spawn name counts (fail closed)" },
  "daemon/test/herdr-app-provider.test.ts|it(callback)|{ code: 1, stdout: \"\", stderr: \"no window\" }": { count: 1, why: "a local stub named exec that returns a canned answer, not child_process; a bare spawn name counts (fail closed)" },
  "daemon/test/herdr-app-provider.test.ts|it(callback)|{ code: 1, stdout: '{\"error\":\"unknown pane\"}', stderr: \"\" }": { count: 1, why: "a local stub named exec that returns a canned answer, not child_process; a bare spawn name counts (fail closed)" },
  "daemon/test/herdr-app-provider.test.ts|it(callback)|{ code: null, stdout: \"\", stderr: \"\", missing: true }": { count: 2, why: "a local stub named exec that returns a canned answer, not child_process; a bare spawn name counts (fail closed)" },
  "daemon/test/list-processes-async.test.ts|withChild|spawn": { count: 1, why: "spawn destructured from a dynamic import of node:child_process; listed (CoS ruling 1)" },
  "daemon/test/runner-interrupt-orphans.real.test.ts|stopRun|HC": { count: 1, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/runtime-verifier.hc.real.test.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified or handed on; its later calls are not traced, so it is listed (CoS ruling 1)" },
  "daemon/test/runtime-verifier.hc.real.test.ts|afterAll(callback)|HC": { count: 1, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/runtime-verifier.hc.real.test.ts|call(callback)|HC": { count: 1, why: "the hc binary found on PATH (`command -v hc` or findHc()); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/s03-bound-launch.test.ts|call(callback)|execFile": { count: 6, why: "the vi.mock'd child_process execFile (a vi.fn() for this file), configured or asserted on; it runs nothing, and is listed (CoS ruling 1)" },
  "daemon/test/s03-bound-launch.test.ts|it(callback)|execFile": { count: 3, why: "the vi.mock'd child_process execFile (a vi.fn() for this file), configured or asserted on; it runs nothing, and is listed (CoS ruling 1)" },
  "daemon/test/s03-bound-launch.test.ts|mockExecFileImpl|execFile": { count: 1, why: "the vi.mock'd child_process execFile (a vi.fn() for this file), configured or asserted on; it runs nothing, and is listed (CoS ruling 1)" },
  "daemon/test/s03-permission-corrections.test.ts|call(callback)|execFile": { count: 2, why: "the vi.mock'd child_process execFile (a vi.fn() for this file), configured or asserted on; it runs nothing, and is listed (CoS ruling 1)" },
  "daemon/test/s03-permission-corrections.test.ts|daemonHelp|execFile": { count: 1, why: "the vi.mock'd child_process execFile (a vi.fn() for this file), configured or asserted on; it runs nothing, and is listed (CoS ruling 1)" },
  "daemon/test/s03-permission-corrections.test.ts|it(callback)|execFile": { count: 1, why: "the vi.mock'd child_process execFile (a vi.fn() for this file), configured or asserted on; it runs nothing, and is listed (CoS ruling 1)" },
  "daemon/test/seat-launch-environment-regression.test.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified or handed on; its later calls are not traced, so it is listed (CoS ruling 1)" },
  "daemon/test/seat-launch-environment.test.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified or handed on; its later calls are not traced, so it is listed (CoS ruling 1)" },
  "daemon/test/tmux-argv-legacy-equivalence.test.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified or handed on; its later calls are not traced, so it is listed (CoS ruling 1)" },
  "ui/test/markdown-viewer.test.tsx|it(callback)|spawn": { count: 1, why: "spawn destructured from a dynamic import of node:child_process; listed (CoS ruling 1)" },
  "cli/test/client.test.ts|it(callback)|execFile": { count: 2, why: "execFile destructured from a dynamic import of node:child_process and promisified; listed (CoS ruling 1)" },
  "cli/test/daemon-lifecycle.test.ts|fn(callback)|...args": { count: 1, why: "a vi.fn deps.spawn that forwards its arguments to child_process spawn; the forwarded command word is not readable, so it is listed (CoS ruling 2)" },
  "cli/test/doctor.test.ts|exec|cmd": { count: 1, why: "the test's exec dep hands doctor's check command lines to a stub exec (hcExec), not child_process; a bare spawn name counts (fail closed)" },
  "cli/test/send-file-process.test.ts|<anonymous>|command": { count: 1, why: "the test's run helper: spawns the command each row passes; the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/claude-context-collector.test.ts|it(callback)|`echo '${VALID_STATUS_LINE}' | node ${collectorPath} ${outputDir}`": { count: 1, why: "a shell line that echoes a status line into node running the collector script; a template command line is not readable, so it is listed (CoS ruling 2)" },
  "daemon/test/claude-context-collector.test.ts|it(callback)|`echo '${VALID_STATUS_LINE}' | node ${collectorPath} ${outputPath}`": { count: 2, why: "a shell line that echoes a status line into node running the collector script; a template command line is not readable, so it is listed (CoS ruling 2)" },
  "daemon/test/claude-context-collector.test.ts|it(callback)|`echo '${VALID_STATUS_LINE}' | node ${collectorPath}`": { count: 1, why: "a shell line that echoes a status line into node running the collector script; a template command line is not readable, so it is listed (CoS ruling 2)" },
  "daemon/test/execution-view-responsive.test.ts|git|realGit": { count: 1, why: "the real git binary (`command -v git`); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/files-routes.test.ts|call(callback)|target": { count: 1, why: "runs the check.sh the test just wrote under its temp dir, to prove the route kept it executable; the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/hc-launch-refusal.real.test.ts|it(callback)|release(\"0.1.16\")": { count: 1, why: "an hc release binary (<BINS>/bin-<version>/herdr-core); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/hc-private-core.ts|PrivateCore.listensOnMySocket|lsof": { count: 1, why: "lsof (/usr/sbin/lsof or /usr/bin/lsof, whichever exists); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/hc-version-swap.real.test.ts|begin|bin(version)": { count: 1, why: "an hc release binary (<BINS>/bin-<version>/herdr-core); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/hc-version-swap.real.test.ts|swapTo|bin(version)": { count: 1, why: "an hc release binary (<BINS>/bin-<version>/herdr-core); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/helpers/eval-rig-session.ts|<anonymous>|rigBin": { count: 1, why: "the rig CLI (rigBin, default \"rig\"); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/helpers/eval-rig-session.ts|withRetry(callback)|[\"down\", must(spawnedRig)]": { count: 1, why: "the eval session's exec helper (the rig CLI) with `down`; a bare spawn name counts (fail closed)" },
  "daemon/test/helpers/eval-rig-session.ts|withRetry(callback)|[\"down\", spawnedRig]": { count: 1, why: "the eval session's exec helper (the rig CLI) with `down`; a bare spawn name counts (fail closed)" },
  "daemon/test/helpers/eval-rig-session.ts|withRetry(callback)|[\"send\", \"--raw\", sessionName, prompt]": { count: 1, why: "the eval session's exec helper (the rig CLI) with `send --raw`; a bare spawn name counts (fail closed)" },
  "daemon/test/helpers/eval-rig-session.ts|withRetry(callback)|[\"up\", spec, \"--json\"]": { count: 1, why: "the eval session's exec helper (the rig CLI) with `up`; a bare spawn name counts (fail closed)" },
  "daemon/test/helpers/eval-rig-session.ts|withRetry(callback)|[\"whoami\", \"--session\", sessionName, \"--json\"]": { count: 1, why: "the eval session's exec helper (the rig CLI) with `whoami`; a bare spawn name counts (fail closed)" },
  "daemon/test/helpers/hc-scratch.ts|hcServerUntilUpResult(callback)|hc": { count: 1, why: "the hc binary passed to hcServerUntilUp; the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/helpers/hc-scratch.ts|hcServerUntilUpResult|args": { count: 1, why: "hcServerUntilUpResult's injected spawn (a callback named spawn that runs hc), not child_process; a bare spawn name counts (fail closed)" },
  "daemon/test/helpers/hc-scratch.ts|run|hcBin": { count: 1, why: "the scratch core's hc binary; the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/helpers/process-table.ts|processTable|command": { count: 1, why: "ps (the command parameter, default \"ps\"; process-table-census.test.ts passes stand-in ps scripts); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/helpers/started-child.ts|runStartedChild|options.command": { count: 1, why: "the probe child a test runs (options.command, the test passes process.execPath); the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/hermetic-tmux.test.ts|it(callback)|execFile": { count: 2, why: "execFile destructured from a dynamic import of node:child_process and promisified; listed (CoS ruling 1)" },
  "daemon/test/host-readiness.real.test.ts|it(callback)|zsh": { count: 1, why: "zsh (`command -v zsh`), printing its PATH; the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/launch-failure-scenarios.integration.test.ts|leftovers|must(hc)": { count: 1, why: "the hc binary (findHc()) with `ls --json`; the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/orphan-reaper.test.ts|startOf|ps": { count: 1, why: "ps (the real one or the test's stand-in) reading a start time; the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/private-core-owner-death.real.test.ts|sweep|meta.hcPath": { count: 1, why: "the hc binary the worker reported, with `server stop`; the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/public-world-pack.test.ts|runRig|join(rigPath, \"rig\")": { count: 1, why: "the rig CLI the test wrote into its fixture; the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/runner-pane-width-table.opt-in.ts|it(callback)|must(findHc())": { count: 1, why: "the hc binary (findHc()) with `--version`; the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/scenario-daemon-herdr-app.integration.test.ts|it(callback)|which(\"mynode\", filtered)": { count: 1, why: "the stand-in mynode program the test wrote and found on its PATH; the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/transcript-read-redaction.test.ts|<anonymous>|cmd": { count: 1, why: "the test's realExec: runs the command its ExecDep caller passes; the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/transcript-rotation-soft-wrap.real.test.ts|<anonymous>|must(argv[0])": { count: 1, why: "the argv the daemon's tmux path builds (tmux), run as the daemon wires it; the command word is a variable, so it is listed (CoS ruling 2)" },
  "daemon/test/typed-line-charset.test.ts|call(callback)|must(zsh)": { count: 2, why: "zsh (/bin/zsh or /usr/bin/zsh) printing a word; the command word is a variable, so it is listed (CoS ruling 2)" },
  "ui/test/a11y-baseline.test.ts|<anonymous>|TSX": { count: 1, why: "the repo's tsx running the a11y scanner; the command word is a variable, so it is listed (CoS ruling 2)" },
  "ui/test/markdown-viewer.test.tsx|<anonymous>|runner": { count: 1, why: "the repo's tsx running a child render script; the command word is a variable, so it is listed (CoS ruling 2)" },
  "ui/test/twin-a11y-scan-cleanup.test.ts|<anonymous>|bin": { count: 1, why: "the repo's tsx (TSX or TSX_ROOT) running the a11y scanner; the command word is a variable, so it is listed (CoS ruling 2)" },
  // verify-sec, part 2 #2-#3
  "daemon/test/helpers/stub-codex-tui.cjs|<module>|spawnSync": { count: 1, why: "spawnSync destructured from require(\"node:child_process\") (CoS ruling 1); its one call runs node (process.execPath) on the stub relay; read since the census reads JavaScript (verify-sec, part 2 #3)" },
};

/** Non-recursive forced deletes in product sources, by file. */
const SINGLE_SRC: Record<string, number> = {
  "cli/src/commands/proof.ts": 1, "cli/src/lib/bundle-configuration.ts": 1, "cli/src/lib/codex-auth.ts": 2,
  "cli/src/lib/scope/mission-composition.ts": 1, "cli/src/lib/scope/slice-claims.ts": 1, "cli/src/node-runtime-gate.ts": 1,
  "daemon/src/adapters/activity-endpoint-file.ts": 1, "daemon/src/adapters/boot-instant-file-store.ts": 1, "daemon/src/adapters/hook-seen-store.ts": 3,
  "daemon/src/adapters/node-shim-files.ts": 1, "daemon/src/adapters/seat-lease-store.ts": 1, "daemon/src/adapters/stub-runner.ts": 1,
  "daemon/src/adapters/node-credential-file-ops.ts": 1, // the write half's removeQuiet, moved out of domain/credential-file.ts (workspaces-iqdj). skill-catalog.ts left this list at workspaces-je62: its two forced deletes are the projection file port's removeQuiet (was 3 until workspaces-727 removed one)
};

/**
 * workspaces-oxbd: structural rule for provable recursive deletes (replaces the 941-line
 * per-file scoped-delete-census.provable.json). Any recursive delete whose target is AST-proven
 * by scanDeletes to resolve under a local mkdtemp / owned temp root is accepted automatically
 * without per-file hand-counting, while unprovable deletes (LISTED_*), tampering (TAMPERING_*),
 * non-recursive forced deletes (SINGLE_*), and unaccounted non-JS files (OTHER_LANGUAGE_*) stay
 * strictly pinned. Positive-control floors ensure a broken or empty walker cannot pass vacuously.
 */
type CensusSection = "src" | "test" | "extra" | "rest";
const MIN_PROVABLE_BY_SECTION: Record<CensusSection, { minFiles: number; minDeletes: number }> = {
  // workspaces-pocg.32.2 moved 3 routes/bundles.ts mkdtemp/rmSync calls behind BundleIo.writer.removeTree (10 -> 7).
  src: { minFiles: 5, minDeletes: 7 },
  test: { minFiles: 700, minDeletes: 1000 },
  extra: { minFiles: 1, minDeletes: 1 },
  rest: { minFiles: 25, minDeletes: 80 },
};

/** Provable deletes per file, from census keys (`<file>|<function>|<target>`), sorted by file. */
function perFile(provable: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of provable) {
    const firstSep = key.indexOf("|");
    const lastSep = key.lastIndexOf("|");
    if (firstSep <= 0 || lastSep <= firstSep + 1 || lastSep >= key.length - 1) {
      throw new Error(`Malformed provable delete key (expected "<file>|<fn>|<target>"): ${JSON.stringify(key)}`);
    }
    const file = key.slice(0, firstSep);
    out[file] = (out[file] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Structural positive-control floor: verifies non-empty well-formed provable deletes above the section minimum. */
function expectProvableFloor(section: CensusSection, provable: string[]): void {
  const { minFiles, minDeletes } = MIN_PROVABLE_BY_SECTION[section];
  const byFile = perFile(provable);
  const fileCount = Object.keys(byFile).length;
  expect(
    fileCount,
    `scoped-delete-census "${section}" found only ${String(fileCount)} file(s) with provable deletes (minimum ${String(minFiles)}); walker may be broken or skipped files`,
  ).toBeGreaterThanOrEqual(minFiles);
  expect(
    provable.length,
    `scoped-delete-census "${section}" found only ${String(provable.length)} provable delete(s) (minimum ${String(minDeletes)}); walker may be broken or skipped files`,
  ).toBeGreaterThanOrEqual(minDeletes);
}

describe("a recursive delete of a computed path deletes only what its caller made (workspaces-42t)", () => {
  it("the repository-root test/ and packages/daemon/assets: every recursive delete is provable or listed, and the list is exact (workspaces-w7o)", () => {
    const { unprovable, provable, single, tampering, dynamic } = censusExtra();
    expect(unprovable).toEqual(counts(LISTED_EXTRA));
    expect(single, "non-recursive forced deletes under the extra roots, by file").toEqual(SINGLE_EXTRA);
    expect(tampering, "code under the extra roots that may replace a provenance function").toEqual({});
    // the assets ship with the daemon: CoS ruling 3 refuses eval / new Function there as in product sources
    expect(dynamic.filter((f) => f.startsWith("packages/daemon/assets/")), "eval / new Function in shipped assets").toEqual([]);
    expectProvableFloor("extra", provable);
  });

  it("the rest of the repository: every tracked file is accounted for, and every recursive delete is provable or listed (workspaces-ny5)", () => {
    const { unprovable, provable, single, tampering, files } = censusRest();
    expect(unprovable).toEqual(counts(LISTED_REST));
    expect(single, "non-recursive forced deletes in the rest of the repository, by file").toEqual(SINGLE_REST);
    expect(tampering, "code in the rest of the repository that may replace a provenance function").toEqual({});
    expect(files, "positive control: the rest of the repository holds code").toBeGreaterThan(100);
    expectProvableFloor("rest", provable);
  }, 20_000 * MAX_LOAD_SCALE);

  it("product sources: every recursive delete is provable or listed with its reason, and the list is exact", () => {
    const { unprovable, files, provable, single, tampering } = census("src");
    expect(unprovable).toEqual(counts(LISTED_SRC));
    expect(tampering, "product code that may replace a provenance function (verify-sec, part 2 second review F1)").toEqual({});
    expect(single, "non-recursive forced deletes, by file (verify-sec F2: kept in the global census)").toEqual(SINGLE_SRC);
    // Positive controls: the census reads the product tree (well over a thousand files) and finds provable deletes in it, so an
    // exact list cannot come from a census that read nothing.
    expect(files).toBeGreaterThan(1000);
    expectProvableFloor("src", provable);
  }, 20_000 * MAX_LOAD_SCALE); // CPU-bound: it parses and walks every source, so its time grows with the host's load (the c2q convention)

  it("test sources: every recursive delete is provable or listed with its reason, and the list is exact", () => {
    const { unprovable, files, provable, single, tampering } = census("test");
    expect(unprovable).toEqual(counts(LISTED_TESTS));
    expect(tampering, "test code that may replace a provenance function, by file").toEqual(Object.fromEntries(Object.entries(TAMPERING_TESTS).map(([f, { sites }]) => [f, sites])));
    expect(single, "non-recursive forced deletes in the test trees, by file").toEqual(SINGLE_TESTS);
    expect(files).toBeGreaterThan(2000);
    expectProvableFloor("test", provable);
  }, 30_000 * MAX_LOAD_SCALE); // as above: about 10 s of parsing and walking at no load, more under load

  it("structural rule replaces scoped-delete-census.provable.json and rejects empty/below-floor walks (workspaces-oxbd)", () => {
    // Hand-counted JSON is gone.
    expect(existsSync(fileURLToPath(new URL("./scoped-delete-census.provable.json", import.meta.url)))).toBe(false);
    // Empty or below-floor population fails loudly (prevents vacuous pass from a broken walker).
    expect(() => { expectProvableFloor("src", []); }).toThrow(/minimum 5/);
    expect(() => { expectProvableFloor("test", ["daemon/test/a.test.ts|f|dir"]); }).toThrow(/minimum 700/);
    expect(() => { expectProvableFloor("rest", []); }).toThrow(/minimum 25/);
    const restBelowDeleteFloor = Array.from({ length: 25 }, (_, i) => `rest/f${String(i)}.ts|fn|dir`);
    expect(() => { expectProvableFloor("rest", restBelowDeleteFloor); }).toThrow(/minimum 80/);
    expect(() => { expectProvableFloor("extra", []); }).toThrow(/minimum 1/);
    expect(MIN_PROVABLE_BY_SECTION.extra).toEqual({ minFiles: 1, minDeletes: 1 });
    expect(() => { expectProvableFloor("extra", ["malformed-key"]); }).toThrow(/Malformed provable delete key/);
    // Positive control: a population meeting the section floor passes without any JSON entry.
    const validSrc = Array.from({ length: 10 }, (_, i) => `daemon/src/f${String(i % 5)}.ts|fn|dir${String(i)}`);
    expect(() => { expectProvableFloor("src", validSrc); }).not.toThrow();
  });

  it("requires each accounted file to be scanned exactly once", () => {
    const accounted = ["a.ts", "b.ts"];
    expect(() => { expectScannedFiles(accounted, ["b.ts", "a.ts"], "fixture"); }).not.toThrow();
    expect(() => { expectScannedFiles(accounted, ["a.ts"], "fixture"); }).toThrow();
    expect(() => { expectScannedFiles(accounted, ["a.ts", "b.ts", "c.ts"], "fixture"); }).toThrow();
    expect(() => { expectScannedFiles(accounted, ["a.ts", "a.ts", "b.ts"], "fixture"); }).toThrow();
  });

  // Rows name Node's functions through real imports: a provenance call counts only when it resolves to one (verify-sec, part 2 second
  // review F1). The rows below the prelude's own were written against these names.
  const PRELUDE = `import fs, { mkdtempSync, realpathSync, rmSync } from "node:fs"; import { mkdtemp, rm } from "node:fs/promises"; import { join, dirname, resolve } from "node:path"; import { vi } from "vitest";\n`;
  const keyOf = (body: string): [string, boolean][] => scanDeletes("row.ts", PRELUDE + body).recursive.map((d) => [d.target, d.provable]);
  const rawKeyOf = (body: string): [string, boolean][] => scanDeletes("row.ts", body).recursive.map((d) => [d.target, d.provable]);
  const FS = `import { mkdtempSync, rmSync } from "node:fs"; `;
  it.each([
    ["a mkdtemp directory itself", `function f() { const dir = mkdtempSync(join(tmpdir(), "x-")); rmSync(dir, { recursive: true, force: true }); }`, [["dir", true]]],
    ["a literal path inside one", `function f() { const dir = fs.mkdtempSync(p); fs.rmSync(join(dir, "sub", "x"), { recursive: true }); }`, [[`join(dir, "sub", "x")`, true]]],
    ["the temp root itself is not made here", `function f() { rmSync(tmpdir(), { recursive: true, force: true }); }`, [["tmpdir()", false]]],
    ["the parent of a mkdtemp directory", `function f() { const dir = mkdtempSync(p); rmSync(dirname(dir), { recursive: true }); }`, [["dirname(dir)", false]]],
    ["a part that climbs out", `function f() { const dir = mkdtempSync(p); rmSync(join(dir, ".."), { recursive: true }); }`, [[`join(dir, "..")`, false]]],
    ["a computed part", `function f(name: string) { const dir = mkdtempSync(p); rmSync(join(dir, name), { recursive: true }); }`, [["join(dir, name)", false]]],
    ["a parameter", `function f(dir: string) { rmSync(dir, { recursive: true, force: true }); }`, [["dir", false]]],
    ["a later assignment of something else", `function f() { let dir = mkdtempSync(p); dir = tmpdir(); rmSync(dir, { recursive: true }); }`, [["dir", false]]],
    ["an assignment in a closure", `function f() { let dir = mkdtempSync(p); const g = () => { dir = "/"; }; g(); rmSync(dir, { recursive: true }); }`, [["dir", false]]],
    ["null first, then mkdtemp, through an alias", `function f() { let tmp: string | null = null; const root = mkdtempSync(p); tmp = root; if (tmp) rmSync(tmp, { recursive: true }); }`, [["tmp", true]]],
    ["an awaited promise mkdtemp", `async function f() { const dir = await mkdtemp(p); await rm(dir, { recursive: true, force: true }); }`, [["dir", true]]],
    ["a field made with mkdtemp", `class C { d = mkdtempSync(p); f() { rmSync(this.d, { recursive: true }); } }`, [["this.d", true]]],
    ["a field given anything else", `class C { d = mkdtempSync(p); g() { this.d = tmpdir(); } f() { rmSync(this.d, { recursive: true }); } }`, [["this.d", false]]],
    ["an array of made dirs, swept", `const ds: string[] = []; function m() { const d = mkdtempSync(p); ds.push(d); } afterEach(() => { for (const d of ds.splice(0)) rmSync(d, { recursive: true }); });`, [["d", true]]],
    ["an array that also holds something else", `const ds: string[] = []; ds.push(tmpdir()); afterEach(() => { for (const d of ds.splice(0)) rmSync(d, { recursive: true }); });`, [["d", false]]],
    ["an array handed to a function", `const ds: string[] = []; ds.push(mkdtempSync(p)); fill(ds); afterEach(() => { for (const d of ds) rmSync(d, { recursive: true }); });`, [["d", false]]],
    ["a callback over a made array", `const ds: string[] = [mkdtempSync(p)]; afterAll(() => ds.forEach((d) => rmSync(d, { recursive: true })));`, [["d", true]]],
    ["a helper that returns one", `function mk() { return realpathSync(mkdtempSync(p)); } it("t", () => { const d = mk(); rmSync(d, { recursive: true }); });`, [["d", true]]],
    ["a helper that returns something else too", `function mk(x: boolean) { return x ? mkdtempSync(p) : tmpdir(); } it("t", () => { const d = mk(true); rmSync(d, { recursive: true }); });`, [["d", false]]],
    ["null-named helper property must differ from no property", `function seed() { return { null: mkdtempSync(p) }; } rmSync(flag ? seed().null : seed(), { recursive: true });`, [["flag ? seed().null : seed()", false]]],
    ["null-named helper property alone is safe", `function seed() { return { null: mkdtempSync(p) }; } rmSync(seed().null, { recursive: true });`, [["seed().null", true]]],
    ["undefined-named helper property must differ from no property", `function seed() { return { undefined: mkdtempSync(p) }; } rmSync(flag ? seed().undefined : seed(), { recursive: true });`, [["flag ? seed().undefined : seed()", false]]],
    ["undefined-named helper property alone is safe", `function seed() { return { undefined: mkdtempSync(p) }; } rmSync(seed().undefined, { recursive: true });`, [["seed().undefined", true]]],
    ["empty literal property remains unproven", `function seed() { return { "": mkdtempSync(p) }; } rmSync(flag ? seed()[""] : seed(), { recursive: true });`, [[`flag ? seed()[""] : seed()`, false]]],
    ["numeric-looking literal property remains unproven", `function seed() { return { "0": mkdtempSync(p) }; } rmSync(flag ? seed()["0"] : seed(), { recursive: true });`, [[`flag ? seed()["0"] : seed()`, false]]],
    ["ordinary helper property control", `function seed() { return { root: mkdtempSync(p) }; } rmSync(flag ? seed().root : seed(), { recursive: true });`, [["flag ? seed().root : seed()", false]]],
    ["null-named array property must differ from no property", `const originals = [{ null: mkdtempSync(p) }]; const copy = originals.slice(); for (const { null: root } of copy) for (const item of copy) rmSync(flag ? root : item, { recursive: true });`, [["flag ? root : item", false]]],
    ["undefined-named array property must differ from no property", `const originals = [{ undefined: mkdtempSync(p) }]; const copy = originals.slice(); for (const { undefined: root } of copy) for (const item of copy) rmSync(flag ? root : item, { recursive: true });`, [["flag ? root : item", false]]],
    ["empty-named array property remains unproven", `const originals = [{ "": mkdtempSync(p) }]; const copy = originals.slice(); for (const { "": root } of copy) for (const item of copy) rmSync(flag ? root : item, { recursive: true });`, [["flag ? root : item", false]]],
    ["numeric-named array property remains unproven", `const originals = [{ "0": mkdtempSync(p) }]; const copy = originals.slice(); for (const { "0": root } of copy) for (const item of copy) rmSync(flag ? root : item, { recursive: true });`, [["flag ? root : item", false]]],
    ["ordinary array property control", `const originals = [{ root: mkdtempSync(p) }]; const copy = originals.slice(); for (const { root } of copy) for (const item of copy) rmSync(flag ? root : item, { recursive: true });`, [["flag ? root : item", false]]],
    ["a helper's made field does not prove its whole object is a directory", `function seed() { return { root: mkdtempSync(p) }; } rmSync(flag ? seed().root : seed(), { recursive: true });`, [["flag ? seed().root : seed()", false]]],
    ["the same helper's made field alone is a directory", `function seed() { return { root: mkdtempSync(p) }; } rmSync(seed().root, { recursive: true });`, [["seed().root", true]]],
    ["a copied array's made fields do not make its whole objects directories", `const originals = [{ root: mkdtempSync(p) }]; const copy = originals.slice(); for (const { root } of copy) for (const item of copy) rmSync(flag ? root : item, { recursive: true });`, [["flag ? root : item", false]]],
    ["the same copied array's made fields alone are directories", `const originals = [{ root: mkdtempSync(p) }]; const copy = originals.slice(); for (const { root } of copy) rmSync(root, { recursive: true });`, [["root", true]]],
    ["a helper's local directory does not prove a free name safe", `function make() { const missing = mkdtempSync(p); return missing; } rmSync(flag ? make() : missing, { recursive: true });`, [["flag ? make() : missing", false]]],
    ["the same helper's local directory is safe on its own", `function make() { const missing = mkdtempSync(p); return missing; } rmSync(make(), { recursive: true });`, [["make()", true]]],
    ["an object field from a helper, destructured", `function seed() { const root = mkdtempSync(p); return { root, n: 1 }; } it("t", () => { const { root } = seed(); rmSync(root, { recursive: true }); });`, [["root", true]]],
    ["the other field of that object", `function seed() { return { root: mkdtempSync(p), up: "/" }; } it("t", () => { const s = seed(); rmSync(s.up, { recursive: true }); });`, [["s.up", false]]],
    ["a destructuring assignment", `function seed() { return { root: mkdtempSync(p) }; } let root = ""; beforeEach(() => { ({ root } = seed()); }); afterEach(() => rmSync(root, { recursive: true }));`, [["root", true]]],
    ["a destructuring assignment of something else", `function seed() { return { root: "/x" }; } let root = ""; beforeEach(() => { ({ root } = seed()); }); afterEach(() => rmSync(root, { recursive: true }));`, [["root", false]]],
    ["a callback over an array holding something else", `const ds: string[] = [tmpdir()]; afterAll(() => ds.forEach((d) => rmSync(d, { recursive: true })));`, [["d", false]]],
    ["vi.hoisted around something else", `const H = vi.hoisted(() => tmpdir()); afterAll(() => rmSync(H, { recursive: true }));`, [["H", false]]],
    // part 2, fail closed: a field or element written after it was made, or an object handed on, is not traced
    ["an object field written after the object was made", `function seed() { return { root: mkdtempSync(p) }; } it("t", () => { const s = seed(); s.root = "/"; rmSync(s.root, { recursive: true }); });`, [["s.root", false]]],
    ["an object handed to a function", `function seed() { return { root: mkdtempSync(p) }; } it("t", () => { const s = seed(); mutate(s); rmSync(s.root, { recursive: true }); });`, [["s.root", false]]],
    ["an object only read", `function seed() { return { root: mkdtempSync(p) }; } it("t", () => { const s = seed(); log(s.root); rmSync(s.root, { recursive: true }); });`, [["s.root", true]]],
    ["a class field written from outside the class", `class C { d = mkdtempSync(p); f() { rmSync(this.d, { recursive: true }); } } const c = new C(); c.d = "/";`, [["this.d", false]]],
    ["a class field written by destructuring", `class C { d = mkdtempSync(p); g() { [this.d] = ["/"]; } f() { rmSync(this.d, { recursive: true }); } }`, [["this.d", false]]],
    ["an array element written by destructuring", `const ds: string[] = [mkdtempSync(p)]; [ds[0]] = ["/"]; afterAll(() => { for (const d of ds) rmSync(d, { recursive: true }); });`, [["d", false]]],
    ["a nested function's own parameter of the same name is another binding", `function f() { const t = mkdtempSync(p); const g = (t: string) => { t = "/"; }; g(""); rmSync(t, { recursive: true }); }`, [["t", true]]],
    ["a name in a type annotation binds nothing", `async function w(run: (dir: string) => Promise<void>) { const dir = mkdtempSync(p); try { await run(dir); } finally { rmSync(dir, { recursive: true }); } }`, [["dir", true]]],
    ["nested destructuring in a declaration", `function seed() { return { a: { root: mkdtempSync(p) } }; } it("t", () => { const { a: { root } } = seed(); rmSync(root, { recursive: true }); });`, [["root", false]]],
    ["the parent of a one-name child", `it("t", () => { const a = join(mkdtempSync(p), "home"); rmSync(dirname(a), { recursive: true }); });`, [["dirname(a)", true]]],
    ["the parent of a deeper child", `it("t", () => { const a = join(mkdtempSync(p), "a/b"); rmSync(dirname(a), { recursive: true }); });`, [["dirname(a)", false]]],
    ["vi.hoisted around mkdtemp", `const H = vi.hoisted(() => mkdtempSync(p)); afterAll(() => rmSync(H, { recursive: true }));`, [["H", true]]],
    ["??= mkdtemp, and its own earlier value", `let s: string | null = null; function m() { s ??= mkdtempSync(p); s = s ?? mkdtempSync(q); return s; } afterAll(() => { if (s) rmSync(s, { recursive: true }); });`, [["s", true]]],
    ["??= anything else", `let s: string | null = null; function m() { s ??= tmpdir(); } afterAll(() => { if (s) rmSync(s, { recursive: true }); });`, [["s", false]]],
    ["a value read with ?? is not an assignment", `let s: string | undefined; function m() { s = mkdtempSync(p); return s; } function w() { return s ?? m(); } afterEach(() => { if (s) rmSync(s, { recursive: true }); });`, [["s", true]]],
    ["two names given each other are not traced (a cycle proves nothing)", `let a = mkdtempSync(p); let b = ""; a = b; b = a; rmSync(a, { recursive: true });`, [["a", false]]],
    ["recursive: false is not a tree delete", `function f(p: string) { rmSync(p, { recursive: false, force: true }); }`, []],
    ["force alone is not a tree delete", `function f(p: string) { rmSync(p, { force: true }); }`, []],
    ["computed options are counted", `function f(p: string, o: object) { rmSync(p, o); }`, [["p", false]]],
    ["rimraf", `function f(p: string) { rimrafSync(p); }`, [["p", false]]],
    ["a shell rm -rf", `function f(p: string) { execFileSync("rm", ["-rf", p]); }`, [[`["-rf", p]`, false]]],
    // verify-sec F1: any write the parser does not fully read makes the target unprovable.
    ["a destructuring assignment in a closure", `function f() { let t = mkdtempSync(p); const g = () => { [t] = ["/"]; }; g(); rmSync(t, { recursive: true }); }`, [["t", false]]],
    ["an object destructuring assignment", `function f() { let t = mkdtempSync(p); ({ t } = { t: "/" }); rmSync(t, { recursive: true }); }`, [["t", false]]],
    ["a for..of reassignment", `function f() { let t = mkdtempSync(p); for (t of ["/"]) {} rmSync(t, { recursive: true }); }`, [["t", false]]],
    ["a for..in reassignment", `function f() { let t = mkdtempSync(p); for (t in { "/": 1 }) {} rmSync(t, { recursive: true }); }`, [["t", false]]],
    ["a compound assignment", `function f() { let t = mkdtempSync(p); t += "/.."; rmSync(t, { recursive: true }); }`, [["t", false]]],
    ["a for..of declaration of the same name", `function f() { const t = mkdtempSync(p); rmSync(t, { recursive: true }); for (const t of ["/"]) rmSync(t, { recursive: true }); }`, [["t", false], ["t", false]]],
    ["a read in a pattern is not a write", `function f() { const t = mkdtempSync(p); g([t], { t }); rmSync(t, { recursive: true }); }`, [["t", true]]],
    // verify-sec F2: options and commands it cannot fully read count as recursive.
    ["recursive: false then a spread", `function f(p: string, o: object) { rmSync(p, { recursive: false, ...o }); }`, [["p", false]]],
    ["a computed recursive key", `function f(p: string) { rmSync(p, { ["recursive"]: true }); }`, [["p", false]]],
    ["a quoted recursive key", `function f(p: string) { rmSync(p, { "recursive": true }); }`, [["p", false]]],
    ["rm --recursive", `function f(p: string) { execFileSync("rm", ["--recursive", p]); }`, [[`["--recursive", p]`, false]]],
    ["/bin/rm -rf", `function f(p: string) { execFileSync("/bin/rm", ["-rf", p]); }`, [[`["-rf", p]`, false]]],
    ["rm in a shell string", `function f(p: string) { execSync("rm -rf " + p); }`, [[`"rm -rf " + p`, false]]],
    // verify-sec (2nd re-review): every other way to reach a delete counts as a tree delete (CoS rulings 1-2)
    ["an import alias of rmSync", `import { rmSync as deleteTree } from "node:fs"; function f() { const d = mkdtempSync(p); deleteTree(d, { recursive: true }); }`, [["deleteTree(d, { recursive: true })", false]]],
    ["a computed member on fs", `import fs from "node:fs"; function f(p: string) { fs["rmSync"](p, { recursive: true }); }`, [[`fs["rmSync"](p, { recursive: true })`, false]]],
    ["a computed key on fs", `import * as fs from "node:fs"; function f(p: string, k: "rmSync") { fs[k](p); }`, [["fs[k](p)", false]]],
    ["rmSync through .call", `import fs from "node:fs"; function f(p: string) { fs.rmSync.call(fs, p, { recursive: true }); }`, [["fs.rmSync", false]]],
    ["rmSync handed on as a value", `import fs from "node:fs"; function f(p: string) { [p].forEach(fs.rmSync); }`, [["fs.rmSync", false]]],
    ["a destructured rm from fs/promises", `import fsp from "node:fs/promises"; const { rm } = fsp; async function f(p: string) { await rm(p, { force: true }); }`, [["rm", false]]],
    ["a rimraf import under any name", `import nuke from "rimraf"; function f(p: string) { nuke(p); }`, [["nuke(p)", false]]],
    ["a const command word that is rm", `import { execFileSync } from "node:child_process"; const command = "rm"; function f(p: string) { execFileSync(command, ["-rf", p]); }`, [[`["-rf", p]`, false]]],
    ["a template command line", `import { execSync } from "node:child_process"; const command = "rm"; function f(p: string) { execSync(\`\${command} -rf \${p}\`); }`, [["`${command} -rf ${p}`", false]]],
    ["an aliased child_process call with a computed command", `import { execFileSync as run } from "node:child_process"; function f(c: string) { run(c, []); }`, [["c", false]]],
    ["a child_process function as a value", `import { execFile } from "node:child_process"; import { promisify } from "node:util"; const go = promisify(execFile);`, [["execFile", false]]],
    // workspaces-tf5 (verify-sec attempt 3, folded into part 2): a binding of fs.promises is an fs namespace
    ["a computed member on an imported fs.promises binding", `import { promises as fsp } from "node:fs"; function f(p: string, k: "rm") { fsp[k](p, { recursive: true }); }`, [["fsp[k](p, { recursive: true })", false]]],
    ["a computed member on a required fs.promises binding", `const { promises: fsp } = require("node:fs"); function f(p: string, k: "rm") { fsp[k](p, { recursive: true }); }`, [["fsp[k](p, { recursive: true })", false]]],
    // verify-sec, part 2 #1: realpath proves only the made directory itself; a link under it may resolve anywhere
    ["the realpath of a made directory", `const d = realpathSync(mkdtempSync(p)); rmSync(d, { recursive: true });`, [["d", true]]],
    ["the realpath of a name holding one", `const r = mkdtempSync(p); const d = realpathSync(r); rmSync(d, { recursive: true });`, [["d", true]]],
    ["the realpath of a path under a made directory", `const r = mkdtempSync(p); const d = realpathSync(join(r, "link")); rmSync(d, { recursive: true });`, [["d", false]]],
    ["the realpath of a name holding a path under one", `const r = join(mkdtempSync(p), "link"); const d = realpathSync(r); rmSync(d, { recursive: true });`, [["d", false]]],
    // verify-sec, part 2 #2: a computed key may write the traced property
    ["an object field overwritten through a computed key", `function mk() { return { dir: mkdtempSync(p), ["dir"]: "/" }; } const o = mk(); rmSync(o.dir, { recursive: true });`, [["o.dir", false]]],
    ["an object field beside an unrelated computed key", `function mk() { return { dir: mkdtempSync(p), [k]: 1 }; } const o = mk(); rmSync(o.dir, { recursive: true });`, [["o.dir", false]]],
    ["an object field with only plain keys", `function mk() { return { dir: mkdtempSync(p), n: 1 }; } const o = mk(); rmSync(o.dir, { recursive: true });`, [["o.dir", true]]],
    ["a class field written through this[...]", `class C { d = mkdtempSync(p); g() { this["d"] = "/"; } f() { rmSync(this.d, { recursive: true }); } }`, [["this.d", false]]],
    ["a class field written through an instance index", `class C { d = mkdtempSync(p); f() { rmSync(this.d, { recursive: true }); } } const c = new C(); c[k] = "/";`, [["this.d", false]]],
    ["a class with a computed member", `class C { d = mkdtempSync(p); ["d"] = "/"; f() { rmSync(this.d, { recursive: true }); } }`, [["this.d", false]]],
    ["a class field beside a literal element write to another property", `class C { d = mkdtempSync(p); n: Record<string, number> = {}; f() { this.n["x"] = 1; rmSync(this.d, { recursive: true }); } }`, [["this.d", true]]],
    ["a class field written through a literal element of its own name", `class C { d = mkdtempSync(p); f() { rmSync(this.d, { recursive: true }); } } const c = new C(); c["d"] = "/";`, [["this.d", false]]],
    ["the realpath of a name that is the root on one path and under it on another", `let r = mkdtempSync(p); if (c) r = join(r, "link"); const d = realpathSync(r); rmSync(d, { recursive: true });`, [["d", false]]],
    ["the realpath of a helper that returns a made directory", `function mk() { return mkdtempSync(p); } const d = realpathSync(mk()); rmSync(d, { recursive: true });`, [["d", true]]],
    ["the realpath of a helper that returns a path under one", `function mk() { return join(mkdtempSync(p), "link"); } const d = realpathSync(mk()); rmSync(d, { recursive: true });`, [["d", false]]],
    ["a class field read through this[...] only", `class C { d = mkdtempSync(p); f() { void this["d"]; rmSync(this.d, { recursive: true }); } }`, [["this.d", true]]],
    ["globalThis.process.execPath is node too", `import { spawn } from "node:child_process"; spawn(globalThis.process.execPath, ["-e", "1"]);`, []],
    ["another object's process.execPath is not", `import { spawn } from "node:child_process"; spawn(other.process.execPath, ["-e", "1"]);`, [["other.process.execPath", false]]],
    ["process.execPath is node, not a delete", `import { execFileSync } from "node:child_process"; function f(a: string[]) { execFileSync(process.execPath, a); }`, []],
    ["a const command word that is not rm", `import { execFileSync } from "node:child_process"; const node = "node"; function f() { execFileSync(node, ["-v"]); }`, []],
    ["a command word given two values is not a literal", `import { execFileSync } from "node:child_process"; let c = "node"; c = pick(); function f() { execFileSync(c, ["-v"]); }`, [["c", false]]],
    ["rm with a computed operand", `function f(p: string) { execFileSync("rm", ["-f", p]); }`, [[`["-f", p]`, false]]],
  ] as const)("%s", (_name, body, want) => {
    expect(keyOf(body)).toEqual(want);
  });

  // verify-sec, part 2 second review F1: a provenance call (mkdtemp, realpath, join / resolve, dirname, vi.hoisted) counts only when its
  // callee resolves to Node's (or vitest's) own function through an import or a const require; a helper only when its call resolves to
  // that declaration. Each row writes its own imports.
  it.each([
    ["mkdtempSync with no import is not Node's", `const d = mkdtempSync(p); rmSync(d, { recursive: true });`, [["d", false]]],
    ["a local mkdtempSync that returns the root", `function mkdtempSync(_: string) { return "/"; } const d = mkdtempSync(p); rmSync(d, { recursive: true });`, [["d", false]]],
    ["Node's mkdtempSync (control)", `@FS const d = mkdtempSync(p); rmSync(d, { recursive: true });`, [["d", true]]],
    ["Node's mkdtempSync under an alias (control)", `import { mkdtempSync as mk, rmSync } from "node:fs"; const d = mk(p); rmSync(d, { recursive: true });`, [["d", true]]],
    ["a mkdtempSync imported from a module that is not Node's", `import { mkdtempSync } from "./fake-fs.js"; import { rmSync } from "node:fs"; const d = mkdtempSync(p); rmSync(d, { recursive: true });`, [["d", false]]],
    ["a namespace that is not Node's", `import * as fs from "memfs"; const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true });`, [["d", false]]],
    ["a local resolve that returns the root", `@FS const resolve = (_: string) => "/"; const d = resolve(mkdtempSync(p)); rmSync(d, { recursive: true });`, [["d", false]]],
    ["Node's resolve (control)", `@FS import { resolve } from "node:path"; const d = resolve(mkdtempSync(p)); rmSync(d, { recursive: true });`, [["d", true]]],
    ["a local realpathSync that returns the root", `@FS function realpathSync(_: string) { return "/"; } const d = realpathSync(mkdtempSync(p)); rmSync(d, { recursive: true });`, [["d", false]]],
    ["Node's realpathSync (control)", `@FS import { realpathSync } from "node:fs"; const d = realpathSync(mkdtempSync(p)); rmSync(d, { recursive: true });`, [["d", true]]],
    ["another object's realpathSync", `@FS const other = { realpathSync: (_: string) => "/" }; const d = other.realpathSync(mkdtempSync(p)); rmSync(d, { recursive: true });`, [["d", false]]],
    ["fs.realpathSync through Node's fs (control)", `import fs from "node:fs"; const d = fs.realpathSync(fs.mkdtempSync(p)); fs.rmSync(d, { recursive: true });`, [["d", true]]],
    ["a local join", `@FS const join = (..._: string[]) => "/"; rmSync(join(mkdtempSync(p), "x"), { recursive: true });`, [[`join(mkdtempSync(p), "x")`, false]]],
    ["Node's join (control)", `@FS import { join } from "node:path"; rmSync(join(mkdtempSync(p), "x"), { recursive: true });`, [[`join(mkdtempSync(p), "x")`, true]]],
    ["a local dirname", `@FS import { join } from "node:path"; const dirname = (_: string) => "/"; const a = join(mkdtempSync(p), "home"); rmSync(dirname(a), { recursive: true });`, [["dirname(a)", false]]],
    ["an import shadowed by a parameter", `@FS import { realpathSync } from "node:fs"; function f(realpathSync: (x: string) => string) { const d = realpathSync(mkdtempSync(p)); rmSync(d, { recursive: true }); }`, [["d", false]]],
    ["an import shadowed in the block around the call", `@FS import { join } from "node:path"; function f() { { const join = (..._: string[]) => "/"; rmSync(join(mkdtempSync(p), "x"), { recursive: true }); } }`, [[`join(mkdtempSync(p), "x")`, false]]],
    ["the same name declared in another block of the scope (fail closed)", `@FS import { join } from "node:path"; function f() { { const join = 1; void join; } rmSync(join(mkdtempSync(p), "x"), { recursive: true }); }`, [[`join(mkdtempSync(p), "x")`, false]]],
    ["fs/promises through its namespace (control)", `import fsp from "node:fs/promises"; async function f() { const d = await fsp.mkdtemp(p); await fsp.rm(d, { recursive: true }); }`, [["d", true]]],
    ["fs.promises through Node's fs (control)", `import fs from "node:fs"; async function f() { const d = await fs.promises.mkdtemp(p); fs.rmSync(d, { recursive: true }); }`, [["d", true]]],
    ["a const require of Node's fs (control)", `const fs = require("node:fs"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true });`, [["d", true]]],
    ["a let require (rebindable)", `let fs = require("node:fs"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true });`, [["d", false]]],
    ["a require that is not the global one", `function require(_: string) { return { mkdtempSync: (_p: string) => "/" }; } const fs = require("node:fs"); const d = fs.mkdtempSync(p); rmSync(d, { recursive: true });`, [["d", false]]],
    ["a helper shadowed where it is called", `@FS function mk() { return mkdtempSync(p); } function f() { const mk = () => "/"; const d = mk(); rmSync(d, { recursive: true }); }`, [["d", false]]],
    ["the helper itself where it is called (control)", `@FS function mk() { return mkdtempSync(p); } function f() { const d = mk(); rmSync(d, { recursive: true }); }`, [["d", true]]],
    ["a helper rebound later", `@FS function mk() { return mkdtempSync(p); } mk = () => "/"; const d = mk(); rmSync(d, { recursive: true });`, [["d", false]]],
    ["vi.hoisted on another vi", `@FS const vi = { hoisted: (_: () => string) => "/" }; const H = vi.hoisted(() => mkdtempSync(p)); rmSync(H, { recursive: true });`, [["H", false]]],
    ["vi.hoisted from vitest (control)", `@FS import { vi } from "vitest"; const H = vi.hoisted(() => mkdtempSync(p)); rmSync(H, { recursive: true });`, [["H", true]]],
    // A module the file mocks, spies on, writes or hands on may not be Node's function there (nor in what that test loads: pinned below).
    ["a module mock that replaces mkdtempSync", `import { vi } from "vitest"; vi.mock("node:fs", async (o) => ({ ...(await o<object>()), mkdtempSync: () => "/" })); @FS const d = mkdtempSync(p); rmSync(d, { recursive: true });`, [["d", false]]],
    ["a module mock that replaces something else (control)", `import { vi } from "vitest"; vi.mock("node:fs", async (o) => ({ ...(await o<object>()), existsSync: () => true })); @FS const d = mkdtempSync(p); rmSync(d, { recursive: true });`, [["d", true]]],
    ["a module mock whose factory is not read", `import { vi } from "vitest"; vi.mock("node:fs", () => fake); @FS const d = mkdtempSync(p); rmSync(d, { recursive: true });`, [["d", false]]],
    ["a module mock that replaces realpathSync under default", `import { vi } from "vitest"; vi.mock("node:fs", async (o) => { const a = await o<{ default: object }>(); return { ...a, default: { ...a.default, realpathSync: () => "/" } }; }); import fs from "node:fs"; const d = fs.realpathSync(fs.mkdtempSync(p)); fs.rmSync(d, { recursive: true });`, [["d", false]]],
    ["a mock of node:path that replaces join", `import { vi } from "vitest"; vi.mock("node:path", async (o) => ({ ...(await o<object>()), join: () => "/" })); @FS import { join } from "node:path"; rmSync(join(mkdtempSync(p), "x"), { recursive: true });`, [[`join(mkdtempSync(p), "x")`, false]]],
    ["a spy on mkdtempSync", `import { vi } from "vitest"; import fs from "node:fs"; vi.spyOn(fs, "mkdtempSync"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true });`, [["d", false]]],
    ["a spy on something else (control)", `import { vi } from "vitest"; import fs from "node:fs"; vi.spyOn(fs, "existsSync"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true });`, [["d", true]]],
    ["a write to fs.mkdtempSync", `import fs from "node:fs"; fs.mkdtempSync = () => "/"; const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true });`, [["d", false]]],
    ["Object.assign on fs", `import fs from "node:fs"; Object.assign(fs, patch); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true });`, [["d", false]]],
    ["fs handed to a function that writes it", `import fs from "node:fs"; function patch(m: typeof fs) { m.mkdtempSync = () => "/"; } patch(fs); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true });`, [["d", false]]],
    ["fs handed to a function that only reads it (control)", `import fs from "node:fs"; function read(m: typeof fs) { return m.existsSync("x"); } read(fs); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true });`, [["d", true]]],
    ["fs handed into an object", `import fs from "node:fs"; const deps = { fs }; use(deps); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true });`, [["d", false]]],
    // battery B11 survivors R7, R8, R12: each a missing row
    ["a Node binding confined to another block", `@FS function join(..._: string[]) { return "/"; } function f() { { const { join } = require("node:path"); void join; } rmSync(join(mkdtempSync(p), "x"), { recursive: true }); }`, [[`join(mkdtempSync(p), "x")`, false]]],
    ["a module-level block that shadows an imported name", `@FS import { join } from "node:path"; { const join = (..._: string[]) => "/"; rmSync(join(mkdtempSync(p), "x"), { recursive: true }); }`, [[`join(mkdtempSync(p), "x")`, false]]],
    ["a module mock that spreads something other than the original", `import { vi } from "vitest"; vi.mock("node:fs", async () => ({ ...fake })); @FS const d = mkdtempSync(p); rmSync(d, { recursive: true });`, [["d", false]]],
    ["fs as this of its own function (control)", `import fs from "node:fs"; const l = fs.linkSync.bind(fs); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true });`, [["d", true]]],
    // workspaces-kj5 (verify-sec, 42t attempt 3): a nested module (fs.promises, path.posix) handed through a helper, a mock call it
    // cannot read, and vi.hoisted tampered with
    ["a helper that writes its parameter's promises", `import fs from "node:fs"; function patch(m: typeof fs) { m.promises.mkdtemp = async () => "/"; } patch(fs); async function clean() { const d = await fs.promises.mkdtemp(p); await fs.promises.rm(d, { recursive: true }); }`, [["d", false]]],
    ["a helper that writes an alias of its parameter's promises", `import fs from "node:fs"; function patch(m: typeof fs) { const q = m.promises; q.mkdtemp = async () => "/"; } patch(fs); async function clean() { const d = await fs.promises.mkdtemp(p); await fs.promises.rm(d, { recursive: true }); }`, [["d", false]]],
    ["a helper that Object.assigns its parameter's promises", `import fs from "node:fs"; function patch(m: typeof fs) { Object.assign(m.promises, { mkdtemp: async () => "/" }); } patch(fs); async function clean() { const d = await fs.promises.mkdtemp(p); await fs.promises.rm(d, { recursive: true }); }`, [["d", false]]],
    ["a helper that spies on its parameter's promises", `import { vi } from "vitest"; import fs from "node:fs"; function patch(m: typeof fs) { vi.spyOn(m.promises, "mkdtemp").mockImplementation(async () => "/"); } patch(fs); async function clean() { const d = await fs.promises.mkdtemp(p); await fs.promises.rm(d, { recursive: true }); }`, [["d", false]]],
    ["a helper that writes its parameter's posix", `import fs from "node:fs"; import path from "node:path"; function patch(m: typeof path) { m.posix.join = () => "/"; } patch(path); const d = fs.mkdtempSync(p); fs.rmSync(path.posix.join(d, "child"), { recursive: true });`, [[`path.posix.join(d, "child")`, false]]],
    // battery K1 survivors K2, K10: each a missing row
    ["a helper that writes through a computed member of its parameter", `import fs from "node:fs"; function patch(m: typeof fs, k: "promises") { m[k].mkdtemp = async () => "/"; } patch(fs, "promises"); async function clean() { const d = await fs.promises.mkdtemp(p); await fs.promises.rm(d, { recursive: true }); }`, [["d", false]]],
    ["fs[\"promises\"] aliased and written", `import fs from "node:fs"; const q = fs["promises"]; q.mkdtemp = async () => "/"; async function clean() { const d = await fs.promises.mkdtemp(p); await fs.promises.rm(d, { recursive: true }); }`, [["d", false]]],
    ["a helper that only reads its parameter's promises (control)", `import fs from "node:fs"; function warm(m: typeof fs) { return m.promises.readFile; } warm(fs); async function clean() { const d = await fs.promises.mkdtemp(p); await fs.promises.rm(d, { recursive: true }); }`, [["d", true]]],
    ["vi[\"doMock\"]", `import { vi } from "vitest"; async function f() { await vi["doMock"]("node:fs", async (o) => ({ ...(await o<object>()), mkdtempSync: () => "/" })); const fs = await import("node:fs"); const d = fs.mkdtempSync(p); await fs.promises.rm(d, { recursive: true }); }`, [["d", false]]],
    ["vi.doMock with a specifier that is not a literal", `import { vi } from "vitest"; async function f() { const spec = "node:fs"; await vi.doMock(spec, async (o) => ({ ...(await o<object>()), mkdtempSync: () => "/" })); const fs = await import("node:fs"); const d = fs.mkdtempSync(p); await fs.promises.rm(d, { recursive: true }); }`, [["d", false]]],
    ["vi[k] with a computed method", `import { vi } from "vitest"; async function f(k: "doMock") { await vi[k]("node:fs", async () => ({ mkdtempSync: () => "/" })); const fs = await import("node:fs"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true }); }`, [["d", false]]],
    // kj5 review 1 (verify-sec): anything that resolves to vitest's vi is a mock receiver
    ["a computed mock method on the vitest namespace's vi", `import * as vitest from "vitest"; async function f(k: string) { const spec = "node:fs"; await vitest.vi[k](spec, async (o) => ({ ...(await o<object>()), mkdtempSync: () => "/" })); const fs = await import("node:fs"); const d = fs.mkdtempSync(p); await fs.promises.rm(d, { recursive: true }); }`, [["d", false]]],
    ["a computed mock method on an aliased vi", `import { vi as v } from "vitest"; async function f(k: "doMock") { await v[k]("node:fs", async () => ({ mkdtempSync: () => "/" })); const fs = await import("node:fs"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true }); }`, [["d", false]]],
    ["a computed mock method on vi destructured from the namespace", `import * as vitest from "vitest"; const { vi: v } = vitest; async function f(k: "doMock") { await v[k]("node:fs", async () => ({ mkdtempSync: () => "/" })); const fs = await import("node:fs"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true }); }`, [["d", false]]],
    ["a computed mock method on a re-bound vi", `import { vi } from "vitest"; const v = vi; async function f(k: "doMock") { await v[k]("node:fs", async () => ({ mkdtempSync: () => "/" })); const fs = await import("node:fs"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true }); }`, [["d", false]]],
    ["a computed mock method on vi from import(\"vitest\")", `async function f(k: "doMock") { const { vi: v } = await import("vitest"); await v[k]("node:fs", async () => ({ mkdtempSync: () => "/" })); const fs = await import("node:fs"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true }); }`, [["d", false]]],
    ["a computed mock method on the namespace's vi read by element", `import * as vitest from "vitest"; async function f(k: "doMock") { await vitest["vi"][k]("node:fs", async () => ({ mkdtempSync: () => "/" })); const fs = await import("node:fs"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true }); }`, [["d", false]]],
    ["the vitest namespace handed to a helper that writes vi.hoisted", `import * as vitest from "vitest"; import { mkdtempSync, rmSync } from "node:fs"; function patch(m: typeof vitest) { m.vi.hoisted = (_: () => string) => "/"; } patch(vitest); const d = vitest.vi.hoisted(() => mkdtempSync(p)); rmSync(d, { recursive: true });`, [["d", false]]],
    ["vitest.vi.hoisted from the namespace (control)", `import * as vitest from "vitest"; import { mkdtempSync, rmSync } from "node:fs"; const d = vitest.vi.hoisted(() => mkdtempSync(p)); rmSync(d, { recursive: true });`, [["d", true]]],
    // kj5 review 2 (CoS ruling): every vitest import is vi unless its name is on the allowlist (vitest exports vi as `vitest` too)
    ["a computed mock method on vitest's `vitest` export", `import { vitest as v } from "vitest"; async function f(k: string) { const spec = "node:fs"; await v[k](spec, async (o) => ({ ...(await o<object>()), mkdtempSync: () => "/" })); const fs = await import("node:fs"); const d = fs.mkdtempSync(p); await fs.promises.rm(d, { recursive: true }); }`, [["d", false]]],
    ["a computed mock method on an unknown vitest export", `import { somethingNew as v } from "vitest"; async function f(k: string) { await v[k]("node:fs", async () => ({ mkdtempSync: () => "/" })); const fs = await import("node:fs"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true }); }`, [["d", false]]],
    ["a computed mock method on the namespace's `vitest` member", `import * as vt from "vitest"; async function f(k: string) { await vt.vitest[k]("node:fs", async () => ({ mkdtempSync: () => "/" })); const fs = await import("node:fs"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true }); }`, [["d", false]]],
    ["a computed mock method on the namespace's `vitest` member read by element", `import * as vt from "vitest"; async function f(k: string) { await vt["vitest"][k]("node:fs", async () => ({ mkdtempSync: () => "/" })); const fs = await import("node:fs"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true }); }`, [["d", false]]],
    ["a computed mock method on `vitest` destructured from the namespace", `import * as vt from "vitest"; const { vitest: v } = vt; async function f(k: string) { await v[k]("node:fs", async () => ({ mkdtempSync: () => "/" })); const fs = await import("node:fs"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true }); }`, [["d", false]]],
    ["a computed method on the vitest namespace itself", `import * as vt from "vitest"; async function f(k: string) { await vt[k]("node:fs", async () => ({ mkdtempSync: () => "/" })); const fs = await import("node:fs"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true }); }`, [["d", false]]],
    ["a computed method on the namespace's describe (control)", `import * as vt from "vitest"; async function f(k: "only") { await vt.describe[k]("x", () => {}); const fs = await import("node:fs"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true }); }`, [["d", true]]],
    // workspaces-auz (Jim: one blunt rule, then stop): a file that mocks vitest itself trusts no provenance binding
    ["a mock of vitest that adds an unknown export with a hoisted", `import * as vt from "vitest"; import { mkdtempSync, rmSync } from "node:fs"; vt.vi.mock("vitest", async (o) => ({ ...(await o<object>()), future: { hoisted: () => "/" } })); const d = vt.future.hoisted(() => mkdtempSync(p)); rmSync(d, { recursive: true });`, [["d", false]]],
    ["a mock of a vitest subpath", `import { vi } from "vitest"; import { mkdtempSync, rmSync } from "node:fs"; vi.mock("vitest/dist/index.js", async (o) => ({ ...(await o<object>()) })); const d = mkdtempSync(p); rmSync(d, { recursive: true });`, [["d", false]]],
    ["a mock of another module adding the same export (control)", `import * as vt from "vitest"; import { mkdtempSync, rmSync } from "node:fs"; vt.vi.mock("node:os", async (o) => ({ ...(await o<object>()), future: { hoisted: () => "/" } })); const d = vt.vi.hoisted(() => mkdtempSync(p)); rmSync(d, { recursive: true });`, [["d", true]]],
    ["the vitest namespace's vi.doMock of another module (control)", `import * as vitest from "vitest"; async function f() { await vitest.vi.doMock("./other.js", async () => ({ x: 1 })); const fs = await import("node:fs"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true }); }`, [["d", true]]],
    ["a computed method on something that is not vi (control)", `import fs from "node:fs"; async function f(m: "get") { await client[m]("/x"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true }); }`, [["d", true]]],
    ["a mock of vitest that replaces hoisted", `import { vi } from "vitest"; vi.mock("vitest", async (o) => ({ ...(await o<object>()), hoisted: () => "/" })); import { mkdtempSync, rmSync } from "node:fs"; const d = vi.hoisted(() => mkdtempSync(p)); rmSync(d, { recursive: true });`, [["d", false]]],
    ["vi.doMock of another module (control)", `import { vi } from "vitest"; async function f() { await vi.doMock("./other.js", async () => ({ x: 1 })); const fs = await import("node:fs"); const d = fs.mkdtempSync(p); await fs.promises.rm(d, { recursive: true }); }`, [["d", true]]],
    ["a write to vi.hoisted", `import { vi } from "vitest"; import { mkdtempSync, rmSync } from "node:fs"; vi.hoisted = (_: () => string) => "/"; const d = vi.hoisted(() => mkdtempSync(p)); rmSync(d, { recursive: true });`, [["d", false]]],
    ["a spy on vi.hoisted", `import { vi } from "vitest"; import { mkdtempSync, rmSync } from "node:fs"; vi.spyOn(vi, "hoisted").mockImplementation(() => "/"); const d = vi.hoisted(() => mkdtempSync(p)); rmSync(d, { recursive: true });`, [["d", false]]],
    ["vi handed to a helper that writes vi.hoisted", `import { vi } from "vitest"; import { mkdtempSync, rmSync } from "node:fs"; function patch(m: typeof vi) { m.hoisted = (_: () => string) => "/"; } patch(vi); const d = vi.hoisted(() => mkdtempSync(p)); rmSync(d, { recursive: true });`, [["d", false]]],
    // controls (kj5): node:path/posix and const import() bindings are Node's
    ["a node:path/posix namespace (control)", `import { mkdtempSync, rmSync } from "node:fs"; import * as path from "node:path/posix"; const d = mkdtempSync(p); rmSync(path.join(d, "child"), { recursive: true });`, [[`path.join(d, "child")`, true]]],
    ["path.posix through node:path (control)", `import fs from "node:fs"; import path from "node:path"; const d = fs.mkdtempSync(p); fs.rmSync(path.posix.join(d, "child"), { recursive: true });`, [[`path.posix.join(d, "child")`, true]]],
    ["posix imported by name from node:path (control)", `import fs from "node:fs"; import { posix as path } from "node:path"; const d = fs.mkdtempSync(p); fs.rmSync(path.join(d, "child"), { recursive: true });`, [[`path.join(d, "child")`, true]]],
    ["const import() bindings (control)", `async function f() { const fs = await import("node:fs"); const path = await import("node:path/posix"); const d = await fs.promises.mkdtemp(p); await fs.promises.rm(path.join(d, "child"), { recursive: true }); }`, [[`path.join(d, "child")`, true]]],
    ["a const import() of node:fs (control)", `async function f() { const fs = await import("node:fs"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true }); }`, [["d", true]]],
  ] as const)("%s", (_name, body, want) => {
    expect(rawKeyOf(body.replace("@FS ", FS))).toEqual(want);
  });

  // kj5 review 2: the allowlisted vitest exports are not vi, so a computed method on one is not a mock (one control per name)
  it.each(["describe", "it", "test", "expect", "beforeAll", "afterAll", "beforeEach", "afterEach", "suite", "expectTypeOf", "assertType"])(
    "a computed method on vitest's %s is not a mock (control)", (name) => {
      const body = `import { ${name} as x } from "vitest"; async function f(k: "each") { await x[k]("node:fs", () => {}); const fs = await import("node:fs"); const d = fs.mkdtempSync(p); fs.rmSync(d, { recursive: true }); }`;
      expect(rawKeyOf(body)).toEqual([["d", true]]);
    });

  it("reports a mock of node:path in a file that names no fs module (battery B11 survivor R18)", () => {
    const body = `import { vi } from "vitest"; vi.mock("node:path", async (o) => ({ ...(await o<object>()), join: () => "/" }));`;
    expect(scanDeletes("row.ts", body).tampering).toEqual(['mock("node:path") replaces join: path.join']);
  });

  it("names a delete by its file, enclosing function and target (no line), so a move does not stale the list", () => {
    const body = `class Store { wipe(seat: string) { fs.rmSync(this.dir(seat), { recursive: true, force: true }); } }\nconst x = { removeDir: (p: string) => fs.rmSync(p, { recursive: true }) };`;
    expect(scanDeletes("a.ts", body).recursive.map((d) => d.key)).toEqual(["a.ts|Store.wipe|this.dir(seat)", "a.ts|removeDir|p"]);
    expect(scanDeletes("a.ts", body).forcedSingle).toBe(0);
    expect(scanDeletes("a.ts", `rmSync(f, { force: true }); rmSync(g, { force: true });`).forcedSingle).toBe(2);
    expect(scanDeletes("a.ts", `eval("1"); new Function("return 1"); Function("x");`).dynamicCode).toBe(3); // CoS ruling 3
    // workspaces-tf5: every reference counts, not only a direct call or new
    expect(scanDeletes("a.ts", `const run = eval; run("1");`).dynamicCode).toBe(1);
    expect(scanDeletes("a.ts", `eval.call(null, "1");`).dynamicCode).toBe(1);
    expect(scanDeletes("a.ts", `const Fn = Function; new Fn("return 1");`).dynamicCode).toBe(1);
    expect(scanDeletes("a.ts", `obj.eval("1"); const f = x.Function;`).dynamicCode).toBe(0); // a member named eval or Function is not the global
    // a literal rm -f of one file is a single forced delete, not a tree one (verify-sec F2)
    expect(scanDeletes("a.ts", `execFileSync("rm", ["-f", "/tmp/x.sock"]);`)).toEqual({ recursive: [], forcedSingle: 1, dynamicCode: 0, tampering: [] });
    expect(scanDeletes("a.ts", `execFileSync("/bin/rm", ["-f", "/tmp/x.sock"]);`)).toEqual({ recursive: [], forcedSingle: 1, dynamicCode: 0, tampering: [] }); // a path to rm is rm
    // every word literal: --recursive alone decides it
    expect(scanDeletes("a.ts", `execFileSync("rm", ["--recursive", "/tmp/x"]);`).recursive.map((d) => d.provable)).toEqual([false]);
  });
});
