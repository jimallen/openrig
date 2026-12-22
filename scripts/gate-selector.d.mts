// Types for scripts/gate-selector.mjs, which checks each of its exports against this file (gate-selector-core.d.mts says
// how, and names the test that covers values declared only here).
import type { GateImportResolver, GatePackageTests, GateSelectionPlan, NightlyEntry } from "./gate-selector-core.mjs";

export interface GateSelectorOptions {
  worktree: string;
  base: string;
  nightlyDir: string;
  jsonOut: string;
  nowIso: string;
}

export function defaultNightlyDirForWorktree(worktree: string): string;
export function resolveDefaultBaseRef(worktree: string): string | null;
export function loadNightlyEntries(nightlyDir: string): NightlyEntry[];
export function collectPackageTests(worktree: string): GatePackageTests;
export function makeRepoImportResolver(
  worktree: string,
  workspaceExports: ReadonlyMap<string, string>,
): GateImportResolver;
export function parseCliArgs(argv: readonly string[]): GateSelectorOptions;
export function runGateSelector(opts: GateSelectorOptions): GateSelectionPlan;
