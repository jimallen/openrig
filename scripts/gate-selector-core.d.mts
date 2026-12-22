// Types for scripts/gate-selector-core.mjs. Importers see this file instead of the .mjs. The .mjs checks each of its
// exports against it (@type {typeof import("./gate-selector-core.mjs").name}), so an export with another type fails the
// checkJs project. scripts/gate-selector-declarations.test.mjs fails when the two files do not export the same names.

export type GatePackage = "daemon" | "cli" | "tui";
export type GatePackageTests = Record<GatePackage, string[]>;

export interface GateFileSources {
  get(relPath: string): string | undefined;
}
export type GateImportResolver = (fromFile: string, spec: string) => string | null;

export interface SharedArtery {
  readonly id: string;
  readonly label: string;
  readonly patterns: readonly RegExp[];
}

export interface SharedArteryHit {
  readonly file: string;
  readonly arteryId: string;
  readonly label: string;
}

export interface NightlyEntry {
  readonly filename: string;
  readonly content: string;
}

export interface ReadableNightlyReport {
  readonly ok: true;
  readonly filename: string;
  readonly datePrefix: string;
  readonly isDryRun: boolean;
  readonly verdict: string;
  readonly endedAt: string;
  readonly endedAtMs: number;
  readonly sha: string | null;
}

export interface UnreadableNightlyReport {
  readonly ok: false;
  readonly filename: string;
  readonly datePrefix?: string;
  readonly isDryRun?: boolean;
  readonly reason: string;
}

export interface NightlyEvaluation {
  readonly ok: boolean;
  readonly status: "GREEN" | "RED" | "STALE" | "MISSING" | "UNPARSEABLE" | "SKIPPED";
  readonly filename: string | null;
  readonly verdict: string | null;
  readonly endedAt: string | null;
  readonly sha?: string | null;
  readonly ageHours: number | null;
  readonly reason: string;
}

export interface VitestLoaderCalls {
  readonly literalSpecifiers: string[];
  readonly hasDynamicTarget: boolean;
}

export interface DynamicReachClassification {
  readonly subprocess: string | null;
  readonly hard: string | null;
}

export interface SubprocessTargetDeclaration {
  readonly present: boolean;
  readonly valid: boolean;
  readonly none: boolean;
  readonly targets: string[];
  readonly error: string | null;
}

export interface GateSlowTest {
  readonly file: string;
  readonly pkgRel: string;
  readonly reason: string;
}

export interface GatePackagePlan {
  readonly total: number;
  readonly censusCount: number;
  readonly fastCount: number;
  readonly slowTotal: number;
  readonly selectedSlow: readonly GateSlowTest[];
  readonly excludedSlow: readonly GateSlowTest[];
}

export interface GateSelectionPlan {
  readonly mode: "reach-only" | "full";
  readonly baseRef: string | null;
  readonly headRef: string | null;
  readonly changedFiles: readonly string[];
  readonly changedIdentifiers: readonly string[];
  readonly arteryHits: readonly SharedArteryHit[];
  readonly nightly: NightlyEvaluation;
  readonly fallbackReasons: readonly string[];
  readonly packages: Record<GatePackage, GatePackagePlan>;
}

/** Path and binary bindings that one test-tree file defines, read statically from its text. */
export interface FileStaticEnv {
  readonly clean: string;
  readonly pathBindings: Map<string, string>;
  readonly extBinBindings: Map<string, string>;
  readonly conditionalExtBins: Map<string, { readonly optProp: string; readonly bin: string }>;
  readonly pureStringConsts: Map<string, string>;
  readonly pureStringRanges: Map<string, [start: number, end: number]>;
  readonly derivedTargets: Set<string>;
  readonly evalPathExpr: (expr: string) => string | null;
  readonly recordIfRepoFile: (rawVal: string | null | undefined) => string | null;
}

export interface NamedImport {
  readonly file: string;
  readonly exported: string;
}

/** A file lookup made during an analysis, and whether the file had any text. */
export type FileSourceProbe = [path: string, present: boolean];

/** Everything read from the text of one file. The nullable members are filled in when an analysis first needs them. */
export interface ParsedGateFile {
  readonly rawSrc: string;
  readonly resolveImport: GateImportResolver;
  readonly clean: string;
  readonly hardInd: string | null;
  readonly subprocessInd: string | null;
  readonly resolvedSpecs: readonly { readonly spec: string; readonly normTarget: string | null }[];
  readonly targets: readonly string[];
  readonly unresolvedLocalSpec: string | null;
  readonly unallowedExternalSpec: string | null;
  namedImports: Map<string, NamedImport> | null;
  standaloneEnv: FileStaticEnv | null;
  standaloneEnvProbes: FileSourceProbe[] | null;
  standaloneClassify: { readonly addedTargets: readonly string[]; readonly underivable: readonly string[] } | null;
}

export interface DerivedRootBatchResult {
  readonly localTargets: readonly string[];
  readonly localUnderivable: readonly string[];
  readonly closureSources: readonly (readonly [file: string, source: string | undefined])[];
  readonly batchProbes?: readonly FileSourceProbe[];
  readonly resolveImport: GateImportResolver;
}

export interface GateAnalysisCache {
  readonly derivedRootCache: Map<string, DerivedRootBatchResult>;
  readonly fileParseCache: Map<string, ParsedGateFile>;
  readonly resolveCacheByFn: WeakMap<GateImportResolver, Map<string, string | null>>;
}

export interface GatePlanInput {
  readonly baseRef: string;
  readonly headRef: string;
  readonly changedFiles: readonly string[];
  readonly diffText: string;
  readonly packageTests: GatePackageTests;
  readonly fileSources: GateFileSources;
  readonly resolveImport: GateImportResolver;
  readonly nightlyEntries: readonly NightlyEntry[];
  readonly nowMs: number;
  readonly maxNightlyAgeMs?: number;
  readonly binEntryFiles?: readonly string[];
  readonly analysisCache?: GateAnalysisCache | null;
}

export interface DerivedSubprocessTargets {
  readonly targets: string[];
  readonly underivable: string[];
}

export interface GateRefusal {
  readonly ok: false;
  readonly code: "INVALID_SHAPE" | "HEAD_DRIFT";
  readonly error: string;
}

export interface GateModeSummary {
  readonly mode: "full" | "reach-only" | "unselected";
  readonly excludedCounts: Record<GatePackage, number>;
  readonly excludedTotal: number;
  readonly reason: string | null;
  readonly label: string;
  readonly gateModeLine: string;
}

export const MAX_NIGHTLY_AGE_MS: number;
export const NIGHTLY_FILENAME_RE: RegExp;
export const SHA40_RE: RegExp;
export const GATE_PACKAGES: readonly GatePackage[];
export const SHARED_ARTERIES: readonly SharedArtery[];
export const SUBPROCESS_TARGET_DIRECTIVE: string;
export const SAFE_STATIC_EXTERNAL_IMPORTS: readonly string[];

export function extractPackageBinSources(
  pkgDirName: string,
  pkgJson: { readonly bin?: unknown } | null | undefined,
): string[];
export function normalizeRelPath(filePath: string): string;
export function matchSharedArteries(
  changedFiles: readonly string[],
  options?: { readonly extraEntryFiles?: readonly string[] },
): SharedArteryHit[];
export function parseNightlyReport(filename: string, content: string): ReadableNightlyReport | UnreadableNightlyReport;
export function evaluateNightlyReports(
  entries: readonly NightlyEntry[],
  nowMs: number,
  maxAgeMs?: number,
): NightlyEvaluation;
export function isCensusTestFile(relPath: string): boolean;
export function isSlowTestFile(relPath: string): boolean;
export function parseSubprocessTargetDeclaration(source: string): SubprocessTargetDeclaration;
export function extractVitestLoaderCalls(source: string, preClean?: string): VitestLoaderCalls;
export function extractImportSpecifiers(source: string, preClean?: string, preVitestCalls?: VitestLoaderCalls): string[];
export function extractChangedIdentifiers(diffText: string): string[];
export function isAllowedExternalImport(spec: unknown): boolean;
export function isSubprocessDynamicIndicator(kind: unknown): boolean;
export function classifyDynamicReachIndicators(
  source: string,
  preClean?: string,
  preVitestCalls?: VitestLoaderCalls,
): DynamicReachClassification;
export function detectDynamicReachIndicator(source: string): string | null;
export function createGateAnalysisCache(): GateAnalysisCache;
export function deriveSubprocessTargetsForFile(
  startFile: string,
  fileSources: GateFileSources,
  resolveImport: GateImportResolver,
  derivedRootCache?: Map<string, DerivedRootBatchResult> | GateAnalysisCache | null,
): DerivedSubprocessTargets;
export function selectGatePlan(input: GatePlanInput): GateSelectionPlan;
export function buildVitestArgs(workers: string | number, excludedPkgRels: readonly string[]): string[];
export function resolveGateMode(options?: {
  readonly envReachOnly?: string | undefined;
  readonly sawFull?: boolean;
  readonly sawReachOnly?: boolean;
}): { readonly ok: true; readonly full: boolean } | { readonly ok: false; readonly error: string };
export function makeFullSelectionPlan(options?: {
  readonly headRef?: string | null;
  readonly baseRef?: string | null;
  readonly reason?: string;
  readonly packageTests?: GatePackageTests | null;
}): GateSelectionPlan;
/** The plan is unverified JSON. Only the members this function reads are checked, so it comes back untyped. */
export function validateSelectionPlan(
  plan: unknown,
  expectedHead: string | null | undefined,
): { readonly ok: true; readonly plan: unknown } | GateRefusal;
export function appendExcludedFlagsToCommand(
  baseCmd: string,
  plan: unknown,
  pkg: string,
  expectedHead: string | null | undefined,
): { readonly ok: true; readonly command: string } | GateRefusal;
export function summarizeSelectionPlan(
  plan: unknown,
  options?: {
    readonly requestedFull?: boolean;
    readonly expectedHead?: string | null;
    readonly missing?: boolean;
    readonly unreadable?: boolean;
  },
): GateModeSummary;
export function formatSelectionReport(plan: GateSelectionPlan): string;
