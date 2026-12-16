// workspaces-d0dsu: hc-test-isolation held tree-wide rules (no test reads the account record; no hard-coded scratch root) but
// its name matched none of the census set's patterns, so owners and reviewers who run the census set at hand-back never ran it,
// and gate G130 (2026-12-16) caught four violations only at the merge gate.
//
// Census (instrument: a text scan of every *.test.ts under packages/*/test and test/; candidates by helpers/census-candidates.ts:
// a file that declares a census, or one that scans a tree, judged by what it does, verify-qa F1). Every candidate is in the
// census set (scripts/unit-check.mjs isCensusSetMember, the one definition) or classified below with its reason. A daemon test
// that scans a tree ordinary units edit (package src or test trees, every agent spec, every shipped skill) must be in the set;
// a new candidate outside the set fails here until it is renamed in or classified. The population is printed on every run.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isCensusSetMember } from "../../../scripts/unit-check.mjs";
import { declaresCensus, isCensusCandidate, scansATree } from "./helpers/census-candidates.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * Every census candidate outside the daemon census set, by class:
 * - not-a-repo-scan: its enumerations are of trees the test made (mkdtemp, tmpdir), runtime state, or named files.
 * - module-local: it declares a census of named files, one module or a fixture.
 * - feature-folder: it scans one feature's own repo folder (a fixtures, scenarios, plugin or policy folder), not a tree ordinary
 *   units edit, so it stays in its own suite.
 * - tree-wide-outside-daemon: it scans a tree but lives in the cli, tui or ui suite, outside the daemon-only set.
 * Classified by reading each file (evidence: .workspaces/build-arch2/evidence/d0dsu/classified-all.tsv).
 */
type CensusClass = "not-a-repo-scan" | "module-local" | "feature-folder" | "tree-wide-outside-daemon";
const OUTSIDE_THE_SET: Readonly<Record<string, { readonly class: CensusClass; readonly why: string }>> = {
  "packages/cli/test/bundle-formats.test.ts": { class: "tree-wide-outside-daemon", why: "readdirSync over docs/reference/schemas and its fixtures, each validated" },
  "packages/cli/test/client-headers.test.ts": { class: "tree-wide-outside-daemon", why: "recursive readdirSync of packages/<pkg>/src for header guards" },
  "packages/cli/test/damaged-columns-conformance.test.ts": { class: "tree-wide-outside-daemon", why: "recursive readdirSync over packages/{cli,tui,ui}/src for fallback copies" },
  "packages/cli/test/default-host-literal-census.test.ts": { class: "tree-wide-outside-daemon", why: "git ls-files and a TypeScript parse over packages/cli/src; census-named, but outside the daemon-only set" },
  "packages/cli/test/g2ss-response-classifier-census.test.ts": { class: "tree-wide-outside-daemon", why: "a TypeScript parse over the CLI's response classifiers; census-named, but outside the daemon-only set" },
  "packages/cli/test/home-token-chokepoint.test.ts": { class: "tree-wide-outside-daemon", why: "git ls-files over packages/cli/src and packages/tui/src" },
  "packages/cli/test/home-token-sites.test.ts": { class: "tree-wide-outside-daemon", why: "git ls-files over packages/*/src" },
  "packages/cli/test/lifecycle-db-path.test.ts": { class: "tree-wide-outside-daemon", why: "recursive readdirSync over packages/cli/src checking no .prepare( calls" },
  "packages/cli/test/node-runtime-gate.test.ts": { class: "tree-wide-outside-daemon", why: "recursive readdirSync of packages/cli/src checking better-sqlite3 imports" },
  "packages/cli/test/ob79-health-refusal-callers.test.ts": { class: "tree-wide-outside-daemon", why: "recursive readdirSync over packages/cli/src" },
  "packages/cli/test/package-working-directory.test.ts": { class: "not-a-repo-scan", why: "readdirSync of temp cache-probe folder for tsx- entries" },
  "packages/cli/test/packaging-deps-mirror.test.ts": { class: "tree-wide-outside-daemon", why: "recursive readdirSync over packages/daemon/src and packages/cli/src from __dirname" },
  "packages/cli/test/refusal-hint-verbs.test.ts": { class: "tree-wide-outside-daemon", why: "git ls-files over cli/tui src plus ts.createProgram over them" },
  "packages/cli/test/restore-packet.test.ts": { class: "not-a-repo-scan", why: "readdirSync of mkdtemp tmpRoot; createProgram is CLI not ts" },
  "packages/cli/test/runtime-alias-census.test.ts": { class: "tree-wide-outside-daemon", why: "parses every packages/cli/src file (git ls-files) for runtime unions; census-named but in the cli suite" },
  "packages/cli/test/scope-commands.test.ts": { class: "not-a-repo-scan", why: "readdirSync of temp missionsRoot slices and proof folders" },
  "packages/cli/test/scope-slice-claims.test.ts": { class: "not-a-repo-scan", why: "readdirSync of mkdtemp mission slices folder" },
  "packages/cli/test/self-host-identity-reads.test.ts": { class: "tree-wide-outside-daemon", why: "recursive readdirSync over packages/ (every package src)" },
  "packages/cli/test/send.test.ts": { class: "tree-wide-outside-daemon", why: "recursive readdirSync over packages/*/src for sender-identity sites" },
  "packages/cli/test/transcript-read-token.test.ts": { class: "tree-wide-outside-daemon", why: "git ls-files over packages/cli/src and packages/tui/src" },
  "packages/cli/test/transport-client-budget.test.ts": { class: "tree-wide-outside-daemon", why: "recursive readdirSync over packages/cli/src" },
  "packages/cli/test/up-request-body.test.ts": { class: "tree-wide-outside-daemon", why: "recursive readdirSync over packages/cli/src for /api/up sites" },
  "packages/cli/test/worktree-gc.test.ts": { class: "not-a-repo-scan", why: "recursive readdirSync snapshot of temp fixture root" },
  "packages/daemon/test/a3-createapp-handle-siblings.test.ts": { class: "module-local", why: "one file's throw sites (src/server.ts)" },
  "packages/daemon/test/a3-snapshot-consumers.test.ts": { class: "module-local", why: "the named call sites of one function, pinned by list" },
  "packages/daemon/test/agy-runtime-adapter.test.ts": { class: "not-a-repo-scan", why: "readdirSync of mkdtemp state and outside dirs" },
  "packages/daemon/test/agy-stale-cwd-culture.test.ts": { class: "not-a-repo-scan", why: "readdirSync injected as adapter fsOps over temp seat dirs" },
  "packages/daemon/test/builtin-policy-reference.test.ts": { class: "feature-folder", why: "readdirSync of packages/daemon/policies/builtin, exact inventory checked" },
  "packages/daemon/test/bundle-carried-vendor-guard.test.ts": { class: "feature-folder", why: "readdirSync of daemon context-packs-src, checks every built-in pack" },
  "packages/daemon/test/bundle-create-author-tree.test.ts": { class: "not-a-repo-scan", why: "readdirSync of mkdtemp isolatedTemp staging folder" },
  "packages/daemon/test/bundle-reinstall.test.ts": { class: "not-a-repo-scan", why: "readdirSync of temp home bundle-backups and target folders" },
  "packages/daemon/test/claude-activity-hook-delivery.test.ts": { class: "not-a-repo-scan", why: "git ls-files --stage of one named asset file" },
  "packages/daemon/test/claude-config-dir.test.ts": { class: "not-a-repo-scan", why: "readdirSync injected as adapter fsOps over temp homes" },
  "packages/daemon/test/claude-context-collector.test.ts": { class: "not-a-repo-scan", why: "readdirSync of temp cwd/.openrig and temp parent folder" },
  "packages/daemon/test/claude-launch-identity-contract.test.ts": { class: "not-a-repo-scan", why: "readdirSync of fixture lsp/mcp temp roots" },
  "packages/daemon/test/claude-runtime-adapter.test.ts": { class: "not-a-repo-scan", why: "readdirSync injected as adapter listFiles over temp cwd" },
  "packages/daemon/test/code-mode-cross-harness.test.ts": { class: "not-a-repo-scan", why: "git ls-files -o in temp workspace; readdir fsOps on temp state" },
  "packages/daemon/test/code-mode-relay-process.test.ts": { class: "not-a-repo-scan", why: "readdirSync of mkdtemp home gate folder" },
  "packages/daemon/test/codex-relay-runs-once.test.ts": { class: "not-a-repo-scan", why: "readdirSync of temp home seat-gates seen folder" },
  "packages/daemon/test/codex-runtime-adapter.test.ts": { class: "not-a-repo-scan", why: "listFiles fsOps readdirSync over temp codex home" },
  "packages/daemon/test/compaction-preparation.test.ts": { class: "not-a-repo-scan", why: "git ls-files in mkdtemp fixture repo" },
  "packages/daemon/test/cross-host-messages.real.test.ts": { class: "not-a-repo-scan", why: "readdirSync of daemon node_modules to symlink old build" },
  "packages/daemon/test/daemon-cwd-anchor.test.ts": { class: "not-a-repo-scan", why: "readdirSync of temp cache root for tsx- entries" },
  "packages/daemon/test/daemon-shutdown.test.ts": { class: "not-a-repo-scan", why: "readdirSync of mkdtemp cache dir" },
  "packages/daemon/test/damaged-saved-rows-readers.test.ts": { class: "module-local", why: "the named readers of damaged saved rows, pinned by list" },
  "packages/daemon/test/delivery-review-seat-safety.real.test.ts": { class: "not-a-repo-scan", why: "readdirSync of seat temp dir for tsx- cache entries" },
  "packages/daemon/test/delivery-review.real.test.ts": { class: "not-a-repo-scan", why: "readdirSync of temp scenario dir for tsx- entries" },
  "packages/daemon/test/demo-fixture.test.ts": { class: "feature-folder", why: "readdirSync of the repo's demo/agents folder: the demo fixture's own folder" },
  "packages/daemon/test/dlno-agy-per-seat-home.real.test.ts": { class: "not-a-repo-scan", why: "readdirSync of instance runtime conversation folder" },
  "packages/daemon/test/edg-phase3-artery-scenarios.test.ts": { class: "feature-folder", why: "readdirSync of packages/test-system/scenarios validating every YAML" },
  "packages/daemon/test/eval-fixtures.test.ts": { class: "feature-folder", why: "recursive readdirSync of test-system/evals/fixtures, every manifest parsed" },
  "packages/daemon/test/fixture-home-cleanup.test.ts": { class: "not-a-repo-scan", why: "readdirSync of mkdtemp nested tmp" },
  "packages/daemon/test/fresh-seat-advice.test.ts": { class: "module-local", why: "one module's messages (restore-orchestrator)" },
  "packages/daemon/test/gate-resend-bound.test.ts": { class: "not-a-repo-scan", why: "readdirSync of temp home seat-gate gave-up folder" },
  "packages/daemon/test/hc-hermetic-harness.test.ts": { class: "not-a-repo-scan", why: "readdirSync of mkdtemp registry and base dirs" },
  "packages/daemon/test/hc-runtime-requirements.real.test.ts": { class: "not-a-repo-scan", why: "readdirSync of a temp cache root for tsx- entries" },
  "packages/daemon/test/hook-seen-store.test.ts": { class: "not-a-repo-scan", why: "readdirSync of temp stub seat seen folder" },
  "packages/daemon/test/host-ambient-environment.test.ts": { class: "not-a-repo-scan", why: "readdirSync only to delete temp scratch folder" },
  "packages/daemon/test/long-message.test.ts": { class: "not-a-repo-scan", why: "readdirSync of mkdtemp home spool" },
  "packages/daemon/test/openrig-core-plugin.test.ts": { class: "feature-folder", why: "readdirSync of repo assets/plugins/openrig-core/skills inventory vs expected" },
  "packages/daemon/test/openrig-skills-router-coverage.test.ts": { class: "feature-folder", why: "readdirSync of openrig-core plugin skills folder in repo assets" },
  "packages/daemon/test/openrig-upgrade-skill.test.ts": { class: "not-a-repo-scan", why: "readdirSync of mkdtemp partial root" },
  "packages/daemon/test/packages-routes.test.ts": { class: "not-a-repo-scan", why: "recursive readdirSync fsOps over temp package folder" },
  "packages/daemon/test/pi-killed-command-note-real.test.ts": { class: "not-a-repo-scan", why: "readdirSync of mkdtemp cache root" },
  "packages/daemon/test/pi-operator-login.test.ts": { class: "not-a-repo-scan", why: "readdirSync of temp agentDir and tsx cache folder" },
  "packages/daemon/test/pi-runner-handshake-native.test.ts": { class: "not-a-repo-scan", why: "readdirSync of temp cache folder for tsx- entries" },
  "packages/daemon/test/pi-runner-path-native.test.ts": { class: "not-a-repo-scan", why: "readdirSync of mkdtemp temp cache" },
  "packages/daemon/test/pi-transport-recovery.test.ts": { class: "not-a-repo-scan", why: "readdirSync of temp folder for tsx- cache entries" },
  "packages/daemon/test/plugin-skill-selection-hooks.test.ts": { class: "feature-folder", why: "readdirSync of openrig-core plugin hooks and hooks/scripts in repo" },
  "packages/daemon/test/plugin-stray-vendored-folder.test.ts": { class: "not-a-repo-scan", why: "walks mkdtemp plugin copies for digest/chmod" },
  "packages/daemon/test/private-core-owner-death.real.test.ts": { class: "not-a-repo-scan", why: "readdirSync of /proc to find core processes" },
  "packages/daemon/test/private-instance-account-core.test.ts": { class: "not-a-repo-scan", why: "readdirSync of runtime /run/user/<uid> folder" },
  "packages/daemon/test/progress-review-done-coherence.test.ts": { class: "not-a-repo-scan", why: "only counts mocked readdirSync calls on temp slice proof dir" },
  "packages/daemon/test/proof-judgments.test.ts": { class: "not-a-repo-scan", why: "readdirSync of temp proof home folder" },
  "packages/daemon/test/public-world-pack.test.ts": { class: "feature-folder", why: "readdirSync of repo context-packs-src/world-public, checks every file" },
  "packages/daemon/test/q0ygw9-git-index.test.ts": { class: "not-a-repo-scan", why: "git ls-files -s --debug in mkdtemp scratch repos" },
  "packages/daemon/test/q0ygw9-git-read-confinement.test.ts": { class: "not-a-repo-scan", why: "git ls-files and readdirSync over temp fixture git repos" },
  "packages/daemon/test/queue-ports.test.ts": { class: "module-local", why: "two named reader files and their adapters" },
  "packages/daemon/test/read-only-post-routes.test.ts": { class: "module-local", why: "the route table's own two lists" },
  "packages/daemon/test/refocus-continuation.test.ts": { class: "not-a-repo-scan", why: "readdirSync of temp fixture refocus state folder" },
  "packages/daemon/test/refocus-managed-result.test.ts": { class: "not-a-repo-scan", why: "readdirSync of temp fixture refocus folder" },
  "packages/daemon/test/refocus-occupant-baseline.test.ts": { class: "not-a-repo-scan", why: "readdirSync of mkdtemp state dir" },
  "packages/daemon/test/restore-orchestrator.test.ts": { class: "not-a-repo-scan", why: "readdirSync of tmpDir snapshot cwd and transcript folders" },
  "packages/daemon/test/rig-add-culture.test.ts": { class: "not-a-repo-scan", why: "listFiles fsOps readdirSync over temp home" },
  "packages/daemon/test/rig-expansion-route.test.ts": { class: "module-local", why: "one constant's entries (MEMBER_KEYS)" },
  "packages/daemon/test/rigs-global-skill.test.ts": { class: "feature-folder", why: "recursive readdirSync of repo skills/rigs vs assets copy" },
  "packages/daemon/test/runner-interrupt-orphans.real.test.ts": { class: "not-a-repo-scan", why: "readdirSync of /proc to find run processes" },
  "packages/daemon/test/runner-line-echo.real.test.ts": { class: "not-a-repo-scan", why: "readdirSync of temp cache folder for tsx- entries" },
  "packages/daemon/test/runner-pane-guard.real.test.ts": { class: "not-a-repo-scan", why: "readdirSync of scratch temp cache dirs" },
  "packages/daemon/test/runner-pane-guard.test.ts": { class: "module-local", why: "the runners' own table" },
  "packages/daemon/test/runtime-seat-decisions.test.ts": { class: "module-local", why: "one row of a decision table (row 15)" },
  "packages/daemon/test/saved-startup-contexts.test.ts": { class: "module-local", why: "two named ports and the routes that read them" },
  "packages/daemon/test/scenario-workflow-graphs.test.ts": { class: "feature-folder", why: "readdirSync of packages/test-system/scenarios validating every YAML" },
  "packages/daemon/test/seat-gate-crash.real.test.ts": { class: "not-a-repo-scan", why: "readdirSync of temp cache folder for tsx- entries" },
  "packages/daemon/test/seat-history-reads.test.ts": { class: "module-local", why: "a fixture's session rows" },
  "packages/daemon/test/seat-launch-environment-regression.test.ts": { class: "not-a-repo-scan", why: "readdirSync of mkdtemp fixture bin dir" },
  "packages/daemon/test/simulator-lifecycle.test.ts": { class: "not-a-repo-scan", why: "recursive readdirSync of temp claims and queue folders" },
  "packages/daemon/test/vas2-pre-migration-backup.test.ts": { class: "not-a-repo-scan", why: "readdirSync of temp DB backup folder" },
  "packages/tui/test/imsb-workflow-receipt-provenance.test.ts": { class: "module-local", why: "one module's imports (workflow-model.ts)" },
  "packages/tui/test/opho-refusal-census.test.ts": { class: "tree-wide-outside-daemon", why: "walks packages/tui/src with a TypeScript parse; census-named, but outside the daemon-only set" },
  "packages/tui/test/opho-startup-shape-types.test.ts": { class: "not-a-repo-scan", why: "ts.createProgram on one named file, startup-lines.ts" },
  "packages/tui/test/socket-concurrency.test.ts": { class: "not-a-repo-scan", why: "readdirSync of mkdtemp socket root" },
  "packages/tui/test/startup-is-not-ready.test.ts": { class: "tree-wide-outside-daemon", why: "readdirSync of packages/tui/test auditing every .test.ts file" },
  "packages/tui/test/topology-view.test.ts": { class: "tree-wide-outside-daemon", why: "recursive readdirSync over packages/tui/src from __dirname (one test in a view suite)" },
  "packages/tui/test/tui-harness.test.ts": { class: "not-a-repo-scan", why: "readdirSync of process.cwd() before/after, compares listings only" },
  "packages/ui/test/bundle-no-seroval.test.ts": { class: "not-a-repo-scan", why: "walks a mkdtemp build output folder" },
  "packages/ui/test/on-tone-ink-contrast.test.ts": { class: "tree-wide-outside-daemon", why: "recursive readdirSync over packages/ui/src from __dirname" },
  "packages/ui/test/tone-text-ink-contrast.test.ts": { class: "tree-wide-outside-daemon", why: "recursive readdirSync over packages/ui/src from __dirname" },
  "packages/ui/test/twin-a11y-report.test.ts": { class: "tree-wide-outside-daemon", why: "readdirSync(SRC, recursive) over packages/ui/src from __dirname" },
  "packages/ui/test/twin-a11y-scan-cleanup.test.ts": { class: "not-a-repo-scan", why: "readdirSync of mkdtemp pid and tmp folders" },
  "packages/ui/test/ui-fetch-no-token.test.ts": { class: "tree-wide-outside-daemon", why: "recursive readdirSync over packages/ui/src" },
  "packages/ui/test/warning-ink-contrast.test.ts": { class: "tree-wide-outside-daemon", why: "recursive readdirSync over packages/ui/src from __dirname" },
};

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.name === "node_modules" ? [] : entry.isDirectory() ? walk(join(dir, entry.name)) : entry.name.endsWith(".test.ts") ? [join(dir, entry.name)] : []);
}

describe("census: every census candidate is in the census set or classified with its reason (workspaces-d0dsu)", () => {
  const roots = [join(repoRoot, "test"), ...readdirSync(join(repoRoot, "packages")).map((p) => join(repoRoot, "packages", p, "test"))]
    .filter((d) => existsSync(d) && statSync(d).isDirectory());
  const population = roots.flatMap(walk).map((f) => relative(repoRoot, f).split("\\").join("/")).sort();
  const self = relative(repoRoot, fileURLToPath(import.meta.url)).split("\\").join("/");
  const candidates = population.filter((f) => f !== self && isCensusCandidate(readFileSync(join(repoRoot, f), "utf8")));
  const inTheSet = (f: string): boolean => f.startsWith("packages/daemon/test/") && isCensusSetMember(basename(f));
  const outside = candidates.filter((f) => !inTheSet(f));

  it("positive control: the scan saw every test tree, and the population is printed", () => {
    expect(population.length).toBeGreaterThan(3000);
    expect(candidates.filter(inTheSet).length).toBeGreaterThan(100);
    const byClass: Record<string, number> = {};
    for (const entry of Object.values(OUTSIDE_THE_SET)) byClass[entry.class] = (byClass[entry.class] ?? 0) + 1;
    console.log(`[census-set-membership] population ${String(population.length)} test files; candidates ${String(candidates.length)}: `
      + `${String(candidates.length - outside.length)} in the set, ${String(outside.length)} outside (${JSON.stringify(byClass)})`);
  });

  it("every candidate outside the set is classified, and every classified file is still a candidate outside the set", () => {
    expect(outside).toEqual(Object.keys(OUTSIDE_THE_SET).sort());
  });

  it("no daemon test that scans a tree ordinary units edit is left outside the set", () => {
    const daemonTreeWide = Object.entries(OUTSIDE_THE_SET)
      .filter(([file, entry]) => file.startsWith("packages/daemon/") && entry.class === "tree-wide-outside-daemon")
      .map(([file]) => file);
    expect(daemonTreeWide).toEqual([]);
  });

  it("the daemon tree-wide scans that sat outside the set are in it now", () => {
    for (const name of ["hc-test-isolation", "hc-private-core-start-budget", "test-port-claims", "process-table", "orphan-reaper-bounds",
      "test-tmux-no-user-config", "real-tmux-private-env", "harnesstax-shipped-mcp-servers", "shipped-skill-frontmatter"]) {
      const file = `packages/daemon/test/${name}-census.test.ts`;
      expect(population, file).toContain(file);
      expect(inTheSet(file), file).toBe(true);
    }
  });
});

describe("census candidates are judged by what a file does (verify-qa F1 controls)", () => {
  it("a silent git ls-files scanner of the repo is a candidate, with no census word anywhere", () => {
    const silent = [
      'const REPO = fileURLToPath(new URL("../../..", import.meta.url));',
      'const files = spawnSync("git", ["-C", REPO, "ls-' + 'files", "packages/daemon/test"]).stdout.split("\\n");',
      'it("every test file enforces rule X", () => { for (const f of files) expect(readFile' + 'Sync(f, "utf8")).not.toMatch(/x/); });',
    ].join("\n");
    expect(declaresCensus(silent)).toBe(false);
    expect(scansATree(silent)).toBe(true);
    expect(isCensusCandidate(silent)).toBe(true);
  });

  it("a recursive walk of a repo folder is a candidate; a whole-program load is a candidate", () => {
    const walker = 'const SRC = fileURLToPath(new URL("../src/", import.meta.url));\nconst w = (d) => readdir' + 'Sync(d).flatMap((e) => w(e));\nreadFile' + 'Sync(x);';
    expect(scansATree(walker)).toBe(true);
    expect(scansATree("const program = ts.create" + "Program(roots, options);")).toBe(true);
  });

  it("verify-qa round 2: a __dirname-anchored walk, git ls-files in a shell string, and a walker-helper call are candidates", () => {
    const dirnameWalk = 'const SRC = path.resolve(__dir' + 'name, "../src");\nconst w = (d) => readdir' + 'Sync(d).flatMap((e) => w(e));\nreadFile' + 'Sync(x);';
    const shellLs = 'const REPO = fileURLToPath(new URL("../../..", import.meta.url));\nconst out = execSync("git ls-' + 'files packages/daemon/src", { cwd: REPO });\nreadFile' + 'Sync(out);';
    expect(scansATree(dirnameWalk)).toBe(true);
    expect(scansATree(shellLs)).toBe(true);
    expect(scansATree("const files = walkTs" + "Files(DAEMON_SRC_ROOT);")).toBe(true);
    expect(scansATree("const files = listSource" + "Files(repoRoot);")).toBe(true);
  });

  it("a test that reads only named files, or enumerates without a repo root, is not a candidate", () => {
    expect(isCensusCandidate('const text = readFile' + 'Sync(join(SRC, "server.ts"), "utf8");')).toBe(false);
    expect(isCensusCandidate('const root = mkdtempSync(join(tmpdir(), "x-"));\nfor (const e of readdir' + 'Sync(root)) readFile' + 'Sync(e);')).toBe(false);
  });
});
