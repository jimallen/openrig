import { expect, it } from "vitest";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";

it("keeps a daemon fixture from inheriting another Git repository", () => {
  const env = hermeticGitEnv({ PATH: "/bin", GIT_DIR: "/outside/.git", GIT_WORK_TREE: "/outside", GIT_INDEX_FILE: "/outside/index" });
  expect(env["PATH"]).toBe("/bin");
  expect(env["GIT_DIR"]).toBeUndefined();
  expect(env["GIT_WORK_TREE"]).toBeUndefined();
  expect(env["GIT_INDEX_FILE"]).toBeUndefined();
});
