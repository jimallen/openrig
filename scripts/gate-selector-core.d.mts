// Types for scripts/gate-selector-core.mjs exports used by daemon censuses (workspaces-qfr4f).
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

export interface GateSelectedSlow {
  readonly pkgRel: string;
  readonly reason: string;
}

export interface GateExcludedSlow {
  readonly pkgRel: string;
  readonly reason: string;
}

export interface GatePackagePlan {
  readonly total: number;
  readonly censusCount: number;
  readonly fastCount: number;
  readonly slowTotal: number;
  readonly selectedSlow: readonly GateSelectedSlow[];
  readonly excludedSlow: readonly GateExcludedSlow[];
}

export interface GateSelectionPlan {
  readonly mode: "reach-only" | "full";
  readonly packages: Record<"daemon" | "cli" | "tui", GatePackagePlan>;
}

export interface GateAnalysisCache {
  readonly derivedRootCache: Map<string, DerivedRootBatchResult>;
}

export interface GatePlanInput {
  readonly baseRef: string;
  readonly headRef: string;
  readonly changedFiles: string[];
  readonly diffText: string;
  readonly packageTests: Record<"daemon" | "cli" | "tui", string[]>;
  readonly fileSources: { get(relPath: string): string | undefined };
  readonly resolveImport: (fromFile: string, spec: string) => string | null;
  readonly nightlyEntries: readonly { readonly filename: string; readonly content: string }[];
  readonly nowMs: number;
  readonly analysisCache?: GateAnalysisCache | null;
}

export interface DerivedSubprocessTargets {
  readonly targets: string[];
  readonly underivable: string[];
}

export function classifyDynamicReachIndicators(source: string): DynamicReachClassification;
export interface DerivedRootBatchResult {
  readonly localTargets: readonly string[];
  readonly localUnderivable: readonly string[];
}

export function createGateAnalysisCache(): GateAnalysisCache;
export function deriveSubprocessTargetsForFile(
  startFile: string,
  fileSources: { get(relPath: string): string | undefined },
  resolveImport: (fromFile: string, spec: string) => string | null,
  derivedRootCache?: Map<string, DerivedRootBatchResult> | GateAnalysisCache | null,
): DerivedSubprocessTargets;
export function extractImportSpecifiers(source: string): string[];
export function isSlowTestFile(relPath: string): boolean;
export function parseSubprocessTargetDeclaration(source: string): SubprocessTargetDeclaration;
export function selectGatePlan(input: GatePlanInput): GateSelectionPlan;
