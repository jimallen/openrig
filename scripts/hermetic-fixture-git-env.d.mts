export const HERMETIC_GIT_ENV: Readonly<Record<string, string>>;
export function hermeticGitEnv(base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export function scrubInheritedGitEnv(env?: NodeJS.ProcessEnv): void;
