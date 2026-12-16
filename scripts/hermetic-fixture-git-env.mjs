import os from "node:os";

export const HERMETIC_GIT_ENV = Object.freeze({
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_SYSTEM: os.devNull,
  GIT_CONFIG_NOSYSTEM: "1",
});

export function hermeticGitEnv(base = process.env) {
  return { ...Object.fromEntries(Object.entries(base).filter(([key]) => !key.startsWith("GIT_"))), ...HERMETIC_GIT_ENV };
}

export function scrubInheritedGitEnv(env = process.env) {
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  Object.assign(env, HERMETIC_GIT_ENV);
}
