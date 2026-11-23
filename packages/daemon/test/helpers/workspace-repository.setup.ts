import { installWorkspaceRepository } from "../../src/domain/workspace-repository.js";
import { createNodeWorkspaceRepository } from "../../src/adapters/node-workspace-repository.js";

// workspaces-pocg.3 step 4b: startup installs the node WorkspaceRepository; so does every daemon test file, so a test that reads a real git repository (a throwaway repo
// in a scratch folder) reads it as it always did. A test that wants another repository installs its own and restores this one with installRealWorkspaceRepository().
//
// Unlike the process table's setup, this one loads the adapter at once: its questions are synchronous, so a lazy first-use import cannot serve them. No test mocks
// node:child_process to intercept THIS adapter (the tests that mock it exercise the tmux, Codex and process-table adapters, which import it themselves), and a module that
// imports node:child_process after a test file's vi.mock still gets the mock.
const real = createNodeWorkspaceRepository();

/** The repository every test file starts with: the node adapter. */
export function installRealWorkspaceRepository(): void {
  installWorkspaceRepository(real);
}

installRealWorkspaceRepository();
