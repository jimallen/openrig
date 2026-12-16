import os from "node:os";

/** Hermetic git environment overrides: never read the user's global or system gitconfig (workspaces-y47mk). */
export const HERMETIC_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_SYSTEM: os.devNull,
  GIT_CONFIG_NOSYSTEM: "1",
};

/** Merge hermetic git config isolation into a spawn env (defaults to process.env). */
export function hermeticGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, ...HERMETIC_GIT_ENV };
}
