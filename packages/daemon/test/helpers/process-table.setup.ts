import { installProcessTable, type ProcessTable } from "../../src/domain/process-table.js";

// workspaces-pocg.3 step 4: startup installs the node ProcessTable; so does every daemon test file, so a test that reads the real table (a stub `ps` on PATH, a real
// child) reads it as it always did. A test that wants another table installs its own and restores this one with installRealProcessTable().
//
// The adapter is loaded on first use, not here: a setup file that imported it eagerly would load node-process-table.ts (and node:child_process) before a test
// file's vi.mock is registered, and the cached module would keep the real one.
const lazy: ProcessTable = {
  snapshot: async (format) => (await import("../../src/adapters/node-process-table.js")).createNodeProcessTable().snapshot(format),
  homeOf: async (pid) => (await import("../../src/adapters/node-process-table.js")).createNodeProcessTable().homeOf(pid),
  executablePathsOf: async (pids) => (await import("../../src/adapters/node-process-table.js")).createNodeProcessTable().executablePathsOf(pids),
};

/** The table every test file starts with: the node adapter, loaded when first asked. */
export function installRealProcessTable(): void {
  installProcessTable(lazy);
}

installRealProcessTable();
