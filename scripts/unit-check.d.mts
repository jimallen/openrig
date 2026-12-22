// Types of scripts/unit-check.mjs. The module annotates each export from this file, so the checkJs project fails when the
// two disagree; unit-check.test.mjs compares the exported names.
/** The packages whose test trees hold census set members. */
export type CensusPackage = "daemon" | "cli" | "tui";
/** A list flag of the command line: the vitest files of one package, or node --test files. */
export type FileBucket = CensusPackage | "node";

export interface UnitCheckOptions {
  skipBuild: boolean;
  skipLint: boolean;
  daemon: string[];
  cli: string[];
  tui: string[];
  node: string[];
  censuses: boolean;
  json: boolean;
}

export interface UnitCheckArgs extends UnitCheckOptions {
  help: boolean;
}

/** Counts of `npm run lint` output; null when the output does not report them. */
export interface LintCounts {
  daemonTestErrors: number | null;
  daemonTestAllowlistedFiles: number | null;
  daemonTestCastEscapes: number | null;
  eslintDebtFindings: number | null;
  eslintDebtFiles: number | null;
  summary: string;
}

export interface VitestCounts {
  passed: number;
  failed: number;
  skipped: number;
  todo: number;
  total: number;
  raw: string;
}

export interface VitestSummary {
  testFilesLine: string | null;
  testsLine: string | null;
  testFiles: VitestCounts | null;
  tests: VitestCounts | null;
  summary: string;
}

/** A failing test; title is null for a file that failed to load. */
export interface FailedTest {
  file: string;
  title: string | null;
}

export interface NodeTestCounts {
  tests: number | null;
  suites: number | null;
  pass: number | null;
  fail: number | null;
  cancelled: number | null;
  skipped: number | null;
  todo: number | null;
}

export interface NodeTestSummary extends NodeTestCounts {
  summary: string;
}

export interface CommandSpec {
  stage: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  signal?: string | null;
  error?: string | null;
}

export type RunCommand = (spec: CommandSpec) => Promise<CommandResult>;

export interface UnitCheckDeps {
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  runCommand?: RunCommand;
  now?: () => number;
  discoverCensuses?: (repoRoot: string) => Record<CensusPackage, string[]>;
}

export type StageName = "build" | "lint" | FileBucket;

export interface StageReceipt {
  name: StageName;
  status: "passed" | "failed" | "skipped";
  exitCode: number | null;
  durationMs: number;
  durationSeconds: number | null;
  command: string;
  cwd: string;
  files: string[];
  summary: string;
  metrics: LintCounts | NodeTestSummary | VitestSummary | null;
  failedTests?: { shown: FailedTest[]; omitted: number };
  failureOutput?: string;
}

export interface DiffCheck {
  ok: boolean;
  exitCode: number;
  summary: string;
}

export interface UnitCheckReceipt {
  ok: boolean;
  exitCode: 0 | 1;
  headBefore: string | null;
  headAfter: string | null;
  headPinned: boolean;
  headDrift: boolean;
  cleanBefore: boolean;
  cleanAfter: boolean;
  statusBefore: string[];
  statusAfter: string[];
  diffCheck: DiffCheck;
  stages: StageReceipt[];
  failures: string[];
}

export const REPO_ROOT: string;
export const CENSUS_PACKAGES: readonly ["daemon", "cli", "tui"];
/** Whether a packages/{daemon,cli,tui}/test file name belongs to the census set: *census*.test.ts, *-wiring.test.ts or fork-hexagonal-boundary.test.ts. */
export function isCensusSetMember(name: string): boolean;
/** The census set of a tree per package, as test/<name> paths relative to that package, sorted. Throws when a package has no census. */
export function discoverCensuses(repoRoot: string): Record<CensusPackage, string[]>;
export function stripAnsi(text: string): string;
export function parseArgs(argv: readonly string[]): UnitCheckArgs;
export function scrubEnv(env?: Readonly<Record<string, string | undefined>>): Record<string, string>;
export function parseLintCounts(output: string): LintCounts;
export function parseVitestSummary(output: string): VitestSummary;
export const FAILED_TESTS_CAP: number;
export function parseVitestFailedTests(output: string): FailedTest[];
export function parseNodeTestSummary(output: string): NodeTestSummary;
export function runUnitCheck(rawOpts?: Partial<UnitCheckOptions>, deps?: UnitCheckDeps): Promise<UnitCheckReceipt>;
export function formatMarkdownReceipt(receipt: UnitCheckReceipt): string;
