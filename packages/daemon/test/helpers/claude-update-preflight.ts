import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { inheritedTestEnv } from "./daemon-entrypoint.js";

/** Local Claude settings locations. Server-managed and OS policy are not file sources. */
export interface ClaudeUpdatePreflightOptions {
  readonly home: string;
  readonly workspaceDir: string;
  readonly managedDir: string;
  readonly gitRoot?: string;
  readonly mainWorktreeRoot?: string;
  readonly configDir?: string;
}

/** Git-local settings can live at the repository root and the main worktree root. */
export function claudeSettingsGitRoots(workspaceDir: string): { gitRoot?: string; mainWorktreeRoot?: string } {
  let directory = realpathSync(workspaceDir);
  let found = false;
  for (;;) {
    try { lstatSync(path.join(directory, ".git")); found = true; break; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Claude update preflight cannot inspect repository metadata", { cause: error }); }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  if (!found) return {};
  const result = spawnSync("git", ["rev-parse", "--show-toplevel", "--git-common-dir"], {
    cwd: workspaceDir, encoding: "utf8", timeout: 5000, maxBuffer: 1024 * 1024,
    env: { ...inheritedTestEnv(process.env), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.status !== 0 || result.error) throw new Error("Claude update preflight cannot resolve repository settings roots");
  const lines = result.stdout.split("\n");
  if (lines.length !== 3 || lines[2] !== "" || !lines[0] || !lines[1]) throw new Error("Claude update preflight cannot resolve repository settings roots");
  const commonDir = path.resolve(workspaceDir, lines[1]);
  if (path.basename(commonDir) !== ".git") throw new Error("Claude update preflight cannot verify a nonstandard Git common directory");
  return { gitRoot: path.resolve(workspaceDir, lines[0]), mainWorktreeRoot: path.dirname(commonDir) };
}

export function claudeManagedSettingsDir(platform: NodeJS.Platform): string {
  if (platform === "linux") return "/etc/claude-code";
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode";
  throw new Error("Claude update preflight does not support this platform");
}

/** Refuse a local settings source that could undo the paired arm's update guard. */
export function preflightClaudeUpdateSettings(opts: ClaudeUpdatePreflightOptions): void {
  const files = new Set([
    path.join(opts.configDir ?? path.join(opts.home, ".claude"), "settings.json"),
    path.join(opts.workspaceDir, ".claude", "settings.json"),
    path.join(opts.workspaceDir, ".claude", "settings.local.json"),
    ...(opts.gitRoot ? [path.join(opts.gitRoot, ".claude", "settings.local.json")] : []),
    ...(opts.mainWorktreeRoot ? [path.join(opts.mainWorktreeRoot, ".claude", "settings.local.json")] : []),
    path.join(opts.managedDir, "managed-settings.json"),
  ]);
  const dropins = path.join(opts.managedDir, "managed-settings.d");
  try {
    for (const name of readdirSync(dropins).sort()) {
      if (!name.startsWith(".") && name.toLowerCase().endsWith(".json")) files.add(path.join(dropins, name));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`Claude update preflight refused unreadable managed settings directory: ${dropins}`, { cause: error });
  }
  for (const file of files) {
    let text: string;
    try {
      const st = statSync(file);
      if (!st.isFile() || st.size > 4 * 1024 * 1024) throw new Error("invalid settings file");
      text = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Error(`Claude update preflight refused unreadable settings file: ${file}`, { cause: error });
    }
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new Error(`Claude update preflight refused invalid settings JSON: ${file}`); }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`Claude update preflight refused invalid settings object: ${file}`);
    const env: unknown = (parsed as Record<string, unknown>)["env"];
    if (env === undefined) continue;
    if (typeof env !== "object" || env === null || Array.isArray(env)) throw new Error(`Claude update preflight refused invalid settings env: ${file}`);
    const value = (env as Record<string, unknown>)["DISABLE_UPDATES"];
    if (value !== undefined && value !== "1") throw new Error(`Claude update preflight refused conflicting DISABLE_UPDATES setting: ${file}`);
  }
}
