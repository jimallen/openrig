/**
 * workspaces-o0fxd: the eval's own Claude config home, for every claude-code arm of a live paired eval.
 *
 * A claude-code arm runs with the operator's HOME. With no `claude_config_dir` on the scratch member, both the
 * OpenRig bootstrap and Claude Code itself write the operator's real `~/.claude.json` (and `~/.claude/`). So every
 * claude-code arm runs in an eval home the operator created and logged in to once
 * (`CLAUDE_CONFIG_DIR=<dir> claude`, then `/login`), named by `OPENRIG_EVAL_CLAUDE_HOME`. Nothing here creates,
 * copies or links a credential: the login is the operator's own, made in that home.
 *
 * Fail closed: an unset setting, a value that is or resolves (through a link) to the operator's HOME or default
 * Claude home, or that names or resolves under either home's `.claude` or `.claude.json`, a missing home, or a
 * `.claude.json` in it that is a symbolic link refuses every claude-code arm. "Either home" is env HOME and the
 * account's home from the OS user record, so a mis-set HOME cannot hide the real one. There is no fallback to the
 * default home.
 */

import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { claudeConfigDirFindings, normalizeClaudeConfigDir } from "../../src/domain/provider/claude/claude-config-dir.js";
import { osAccountHome as readAccountHome } from "./trusted-scaffold.js";
import { must } from "./must.js";

/** The operator setting naming the eval Claude home. */
export const EVAL_CLAUDE_HOME_ENV = "OPENRIG_EVAL_CLAUDE_HOME";

/**
 * `home` is the eval Claude home; `operatorHome` is env HOME and `accountHome` the OS user record's home, the two homes
 * it was checked against (the receipt reads both `.claude.json` files).
 */
export type EvalClaudeHomeResolution =
  | { readonly ok: true; readonly home: string; readonly operatorHome: string; readonly accountHome: string }
  | { readonly ok: false; readonly reason: string };

/** The account's home from the OS user record (not env HOME), or null when it cannot be read. */
export function osAccountHome(): string | null {
  try {
    return readAccountHome();
  } catch {
    return null;
  }
}

function isAtOrUnder(candidate: string, dir: string): boolean {
  return candidate === dir || candidate.startsWith(`${dir}${path.sep}`);
}

function realpathOrNull(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}

/**
 * The eval Claude home in its one canonical spelling (Claude names a home's login after the exact path), or why it
 * is refused. `explicit` (a test or caller's choice) wins over `env[OPENRIG_EVAL_CLAUDE_HOME]`; `env.HOME` is the
 * operator's HOME and `accountHome` (default: the OS user record's home) the account's; neither one's Claude state may
 * be the target.
 */
export function resolveEvalClaudeHome(opts: {
  readonly explicit?: string | null;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly accountHome?: string | null;
}): EvalClaudeHomeResolution {
  const raw = opts.explicit !== undefined ? opts.explicit : opts.env[EVAL_CLAUDE_HOME_ENV];
  if (raw === null || raw === undefined || raw.trim().length === 0) {
    return {
      ok: false,
      reason: `eval_claude_home_unset: set ${EVAL_CLAUDE_HOME_ENV} to a Claude config home you created and logged in to (CLAUDE_CONFIG_DIR=<dir> claude); a claude-code arm never runs against the default home`,
    };
  }
  const operatorHome = opts.env["HOME"];
  if (!operatorHome || !path.isAbsolute(operatorHome)) {
    return { ok: false, reason: "eval_claude_home_refused: HOME is not an absolute path, so the default Claude home cannot be ruled out" };
  }
  const accountHome = opts.accountHome !== undefined ? opts.accountHome : osAccountHome();
  if (!accountHome || !path.isAbsolute(accountHome)) {
    return {
      ok: false,
      reason: "eval_claude_home_refused: the account home from the OS user record is not an absolute path, so the default Claude home cannot be ruled out",
    };
  }
  const normalized = normalizeClaudeConfigDir(raw, operatorHome);
  if (!normalized.ok) return { ok: false, reason: `eval_claude_home_refused: ${EVAL_CLAUDE_HOME_ENV} ${normalized.reason}` };
  const home = normalized.value;

  let isDir: boolean;
  try {
    isDir = statSync(home).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    return {
      ok: false,
      reason: `eval_claude_home_missing: ${home} is not an existing directory; create it and log in to it (CLAUDE_CONFIG_DIR=${home} claude)`,
    };
  }

  const realHome = realpathOrNull(home);
  if (realHome === null) return { ok: false, reason: `eval_claude_home_missing: ${home} cannot be resolved` };
  const homes = [...new Set([operatorHome, accountHome])];
  for (const userHome of homes) {
    for (const forbidden of [userHome, path.join(userHome, ".claude")]) {
      const realForbidden = realpathOrNull(forbidden);
      if (realForbidden !== null && realForbidden === realHome) {
        return { ok: false, reason: `eval_claude_home_is_default: ${home} resolves to ${forbidden}, the operator's own Claude state` };
      }
    }
  }
  for (const userHome of homes) {
    for (const state of [path.join(userHome, ".claude"), path.join(userHome, ".claude.json")]) {
      const stateForms = [state, realpathOrNull(state)].filter((form): form is string => form !== null);
      if ([home, realHome].some((candidate) => stateForms.some((form) => isAtOrUnder(candidate, form)))) {
        return { ok: false, reason: `eval_claude_home_is_default: ${home} is or resolves under ${state}, the operator's own Claude state` };
      }
    }
  }

  const statePath = path.join(home, ".claude.json");
  try {
    if (lstatSync(statePath).isSymbolicLink()) {
      return { ok: false, reason: `eval_claude_home_state_link: ${statePath} is a symbolic link; the eval home's state must be its own file` };
    }
  } catch {
    // Absent: Claude and the bootstrap create it inside the eval home.
  }
  return { ok: true, home, operatorHome, accountHome };
}

/** The keys Claude's trust state uses for a workspace: its resolved path and its real path (the bootstrap writes both). */
function workspaceTrustKeys(workspaceDir: string): string[] {
  const keys: Set<string> = new Set([path.resolve(workspaceDir)]);
  const real = realpathOrNull(workspaceDir);
  if (real !== null) keys.add(real);
  return [...keys];
}

type ProjectsRead = { readonly ok: true; readonly projects: Record<string, unknown> | null } | { readonly ok: false; readonly detail: string };

/** Parses `<file>`'s `projects` object, read only. An absent file is `projects: null`; never written. */
function readProjects(file: string): ProjectsRead {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, projects: null };
    return { ok: false, detail: `${file} cannot be read` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, detail: `${file} is not JSON` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ok: false, detail: `${file} is not a JSON object` };
  const projects = (parsed as Record<string, unknown>)["projects"];
  if (projects === undefined) return { ok: true, projects: null };
  if (typeof projects !== "object" || projects === null || Array.isArray(projects)) return { ok: false, detail: `${file} has a projects value that is not an object` };
  return { ok: true, projects: projects as Record<string, unknown> };
}

/** A JSON file's top-level object, or null when it is absent, unreadable, not JSON or not an object (each a "does not set"). */
function readJsonObject(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * workspaces-keq00: the first-run state a Claude home gets from one interactive run (`CLAUDE_CONFIG_DIR=<home> claude`) and an
 * operator's own home has long had, which a home logged in some other way (`claude auth login`) lacks; each is a dialog that holds
 * an unattended arm's pane. Read only, names only, never a credential file. Empty when the home is ready.
 * - `<home>/settings.json` `theme`: the first screen of a fresh home is the theme picker, and choosing writes `theme` there
 *   (measured on Claude Code 2.1.347 in a fresh home: `{"theme":"auto"}`, not in `.claude.json`).
 * - `<home>/settings.json` `skipDangerousModePermissionPrompt: true`: the bypass-permissions warning, through the seat-home rule
 *   OpenRig already applies to a full-bypass seat (claudeConfigDirFindings), so there is one reading of it.
 * - `<home>/.claude.json` `hasCompletedOnboarding: true`: the onboarding flow.
 * Not checkable as a file, so stated rather than checked: workspace trust (each arm's workspace is new; the bootstrap writes its
 * entry and claudeIsolationReceipt checks it) and account-level notices (they live with the account, not the home).
 */
export function evalClaudeHomeFirstRunGaps(home: string): string[] {
  const settingsPath = path.join(home, "settings.json");
  const statePath = path.join(home, ".claude.json");
  const gaps: string[] = [];
  const theme = readJsonObject(settingsPath)?.["theme"];
  if (typeof theme !== "string" || theme.length === 0) {
    gaps.push(`${settingsPath} does not set theme: Claude opens a fresh home on its theme picker`);
  }
  gaps.push(...claudeConfigDirFindings(home, { fullBypass: true, nonInterruptive: false }, {
    exists: existsSync,
    isDirectory: (p) => statSync(p).isDirectory(),
    readFile: (p) => readFileSync(p, "utf8"),
  }));
  if (readJsonObject(statePath)?.["hasCompletedOnboarding"] !== true) {
    gaps.push(`${statePath} does not set hasCompletedOnboarding: true: Claude runs its onboarding flow`);
  }
  return gaps;
}

/**
 * The isolation receipt of one claude-code arm, or null when it holds. The arm's workspace path is unique to the
 * run, so its trust entry tells where the arm's Claude state went: it must be in `<evalHome>/.claude.json`, and in
 * none of `operatorHomes`' `.claude.json` (a byte comparison cannot work on a live host: the operator's own sessions
 * rewrite that file). An unreadable file fails the receipt.
 */
export function claudeIsolationReceipt(input: {
  readonly evalHome: string;
  readonly operatorHomes: readonly string[];
  readonly workspaceDir: string;
}): string | null {
  const keys = workspaceTrustKeys(input.workspaceDir);
  const workspace = path.resolve(input.workspaceDir);
  const evalState = path.join(input.evalHome, ".claude.json");
  const evalRead = readProjects(evalState);
  if (!evalRead.ok) return `claude_isolation_receipt: ${evalRead.detail}`;
  if (evalRead.projects === null || !keys.some((k) => Object.hasOwn(must(evalRead.projects), k))) {
    return `claude_isolation_receipt: ${evalState} has no trust entry for the arm workspace ${workspace}, so the arm did not run in the eval Claude home`;
  }
  for (const operatorHome of new Set(input.operatorHomes.map((h) => path.resolve(h)))) {
    const operatorState = path.join(operatorHome, ".claude.json");
    const read = readProjects(operatorState);
    if (!read.ok) return `claude_isolation_receipt: ${read.detail}`;
    if (read.projects !== null && keys.some((k) => Object.hasOwn(must(read.projects), k))) {
      return `claude_isolation_receipt: the arm workspace ${workspace} has a trust entry in ${operatorState}, so the arm wrote the operator's Claude state`;
    }
  }
  return null;
}
