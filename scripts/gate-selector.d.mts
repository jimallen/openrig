// Types for scripts/gate-selector.mjs exports used by daemon censuses (workspaces-qfr4f).
export function collectPackageTests(worktree: string): Record<"daemon" | "cli" | "tui", string[]>;
export function makeRepoImportResolver(
  worktree: string,
  workspaceExports: ReadonlyMap<string, string>,
): (fromFile: string, spec: string) => string | null;
