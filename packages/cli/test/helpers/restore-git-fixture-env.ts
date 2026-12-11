/** The closed set of Git settings that worktree fixtures temporarily change. */
export const GIT_FIXTURE_ENV_KEYS = [
  "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM",
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
] as const;

/** Restore only the settings saved by a fixture; reject unhandled additions. */
export function restoreGitFixtureEnv(saved: Record<string, string | undefined>): void {
  const allowed: ReadonlySet<string> = new Set(GIT_FIXTURE_ENV_KEYS);
  const unknown = Object.keys(saved).filter((key) => !allowed.has(key));
  if (unknown.length) throw new Error(`Unknown Git fixture environment keys: ${unknown.join(", ")}`);
  if (Object.hasOwn(saved, "GIT_CONFIG_GLOBAL")) {
    if (saved["GIT_CONFIG_GLOBAL"] === undefined) delete process.env["GIT_CONFIG_GLOBAL"]; else process.env["GIT_CONFIG_GLOBAL"] = saved["GIT_CONFIG_GLOBAL"];
  }
  if (Object.hasOwn(saved, "GIT_CONFIG_SYSTEM")) {
    if (saved["GIT_CONFIG_SYSTEM"] === undefined) delete process.env["GIT_CONFIG_SYSTEM"]; else process.env["GIT_CONFIG_SYSTEM"] = saved["GIT_CONFIG_SYSTEM"];
  }
  if (Object.hasOwn(saved, "GIT_CONFIG_NOSYSTEM")) {
    if (saved["GIT_CONFIG_NOSYSTEM"] === undefined) delete process.env["GIT_CONFIG_NOSYSTEM"]; else process.env["GIT_CONFIG_NOSYSTEM"] = saved["GIT_CONFIG_NOSYSTEM"];
  }
  if (Object.hasOwn(saved, "GIT_AUTHOR_NAME")) {
    if (saved["GIT_AUTHOR_NAME"] === undefined) delete process.env["GIT_AUTHOR_NAME"]; else process.env["GIT_AUTHOR_NAME"] = saved["GIT_AUTHOR_NAME"];
  }
  if (Object.hasOwn(saved, "GIT_AUTHOR_EMAIL")) {
    if (saved["GIT_AUTHOR_EMAIL"] === undefined) delete process.env["GIT_AUTHOR_EMAIL"]; else process.env["GIT_AUTHOR_EMAIL"] = saved["GIT_AUTHOR_EMAIL"];
  }
  if (Object.hasOwn(saved, "GIT_COMMITTER_NAME")) {
    if (saved["GIT_COMMITTER_NAME"] === undefined) delete process.env["GIT_COMMITTER_NAME"]; else process.env["GIT_COMMITTER_NAME"] = saved["GIT_COMMITTER_NAME"];
  }
  if (Object.hasOwn(saved, "GIT_COMMITTER_EMAIL")) {
    if (saved["GIT_COMMITTER_EMAIL"] === undefined) delete process.env["GIT_COMMITTER_EMAIL"]; else process.env["GIT_COMMITTER_EMAIL"] = saved["GIT_COMMITTER_EMAIL"];
  }
}
