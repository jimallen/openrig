// workspaces-7oxnt: the environment of the repo's own script tests (scripts/*.test.mjs). npm run test:repo, run-test-repo.mjs and
// the hand-back stages all use these values, so a script test gives one answer in each. package.json cannot import them:
// handback-check-graph.test.mjs checks that its test:repo command exports the same ones.
import { withoutSeatPath } from "./seat-path.mjs";

/** The variables every repo script test runs with. */
export const REPO_TEST_VARIABLES = Object.freeze({ TSX_DISABLE_CACHE: "1" });

/**
 * `env` with those variables, and without a seat's PATH-head folders (what seat-path-preload.mjs does for test:repo).
 * @param {NodeJS.ProcessEnv} env
 * @returns {NodeJS.ProcessEnv}
 */
export function repoTestEnv(env) {
  const cleanPath = withoutSeatPath(env["PATH"]);
  return { ...env, ...REPO_TEST_VARIABLES, ...(cleanPath === undefined ? {} : { PATH: cleanPath }) };
}
