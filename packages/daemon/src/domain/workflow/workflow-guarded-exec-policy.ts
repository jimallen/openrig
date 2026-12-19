// workspaces-q0ygw.3.2 (EDG P3b): pure zero-trust policy evaluator, allowlist grammar, and tracked-spec
// provenance contracts for workflow `guarded_exec` steps (RFC 5.3, Jim Decision 3 confirmed 2026-12-15).
//
// Invariants:
//   - INV-ZERO-TRUST-POLICY: fails closed unless (1) global opt-in `enabled === true`, (2) spec provenance
//     is `builtin_starter` or `tracked_clean`, (3) argv[0] (and optional resolved executable path) is not a
//     forbidden shell/interpreter NAME or path-confused relative path (names only, never file contents: see
//     GUARDED_EXEC_EXECUTABLE_CHECK_SCOPE), and (4) argv matches an explicit per-rig
//     allowlist rule (exact literal argv or argv_prefix + allow_extra_args + forbid_flags, zero globs).
//   - Zero I/O, zero ambient process.env, zero fs/git imports: edge adapters implement
//     WorkflowSpecProvenanceReader and GuardedExecPolicyReader.

/** Synthetic queue destination & actor for daemon-executed `guarded_exec` workflow steps (EDG P3c). */
export const DAEMON_EDG_ACTOR = "daemon:edg" as const;

/** Confirmed Jim Decision 3 defaults and hard ceilings (refused, never clamped). */
export const GUARDED_EXEC_LIMITS: {
  readonly defaultTimeoutMs: number;
  readonly minTimeoutMs: number;
  readonly maxTimeoutMs: number;
  readonly defaultConcurrency: number;
  readonly maxConcurrency: number;
  readonly maxOutputBytes: number;
} = {
  defaultTimeoutMs: 120_000,
  minTimeoutMs: 1_000,
  maxTimeoutMs: 600_000,
  defaultConcurrency: 2,
  maxConcurrency: 4,
  maxOutputBytes: 8_192,
};

/** Closed lowercase basename set of shells, general interpreters, and privilege/exec wrappers forbidden as argv[0]. */
export const FORBIDDEN_GUARDED_EXEC_EXECUTABLES: ReadonlySet<string> = new Set([
  "sh", "bash", "zsh", "dash", "ash", "ksh", "csh", "tcsh", "fish", "cmd", "powershell", "pwsh",
  "node", "nodejs", "deno", "bun", "python", "python2", "python3", "ruby", "perl", "php", "lua",
  "awk", "gawk", "mawk", "nawk", "sed", "env", "xargs", "exec", "eval", "sudo", "su", "doas",
  "ssh", "scp", "curl", "wget",
]);

const VERSIONED_INTERPRETER_PATTERN = /^(?:python|ruby|perl|php|node|bash|zsh|sh)[0-9.]+$/i;
const GLOB_CHAR_PATTERN = /[*?[\]{}]/;
const ALLOWED_ENTRY_KEYS: ReadonlySet<string> = new Set(["argv_prefix", "allow_extra_args", "forbid_flags"]);
const FORBIDDEN_RIG_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype", "*"]);

/** One normalized allowlist entry under a rig's operator-owned policy. */
export interface GuardedExecAllowedCommand {
  readonly argvPrefix: readonly string[];
  readonly allowExtraArgs: boolean;
  readonly forbidFlags: readonly string[];
}

/** Per-rig map of allowlisted commands stored in operator-owned daemon settings (never inside a seat-writable repo). */
export type GuardedExecAllowlistByRig = Readonly<Record<string, readonly GuardedExecAllowedCommand[]>>;

/** Resolved zero-trust policy value object for one rig (carries confirmed runtime ceilings for P3c). */
export interface GuardedExecPolicy {
  readonly enabled: boolean;
  readonly allowedCommands: readonly GuardedExecAllowedCommand[];
  readonly allowedEnvKeys: readonly string[];
  readonly maxConcurrency: number;
  readonly maxOutputBytes: number;
  readonly defaultTimeoutMs: number;
  readonly maxTimeoutMs: number;
}

/** Untrusted provenance failure reasons (fail-closed). */
export type UntrustedProvenanceReason =
  | "untracked_file"
  | "dirty_working_tree"
  | "nested_git_repo"
  | "outside_specs_root"
  | "symlink_escape"
  | "not_in_git_repo"
  | "unreadable_path"
  | "missing_provenance";

/** Derived at scan/load/validation time by WorkflowSpecProvenanceReader (never persisted as a workflow_specs column). */
export type WorkflowSpecProvenance =
  | { readonly kind: "builtin_starter"; readonly resolvedPath: string }
  | { readonly kind: "tracked_clean"; readonly resolvedPath: string; readonly repoRoot: string; readonly headCommit: string }
  | { readonly kind: "untrusted"; readonly reason: UntrustedProvenanceReason };

export type GuardedExecDenialCode =
  | "guarded_exec_disabled"
  | "untrusted_spec_provenance"
  | "forbidden_executable"
  | "unresolved_executable"
  | "command_not_allowlisted"
  | "invalid_policy_limits";

export type GuardedExecPolicyVerdict =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: GuardedExecDenialCode; readonly reason: string };

/** Fail-closed default policy used whenever operator policy is absent or unreadable. */
export const FAIL_CLOSED_GUARDED_EXEC_POLICY: GuardedExecPolicy = {
  enabled: false,
  allowedCommands: [],
  allowedEnvKeys: [],
  maxConcurrency: GUARDED_EXEC_LIMITS.defaultConcurrency,
  maxOutputBytes: GUARDED_EXEC_LIMITS.maxOutputBytes,
  defaultTimeoutMs: GUARDED_EXEC_LIMITS.defaultTimeoutMs,
  maxTimeoutMs: GUARDED_EXEC_LIMITS.maxTimeoutMs,
};

/** Outbound port inspecting a workflow spec file's on-disk and git provenance (adapter: adapters/node-workflow-provenance.ts).
 *  When `parsedContent` is provided, the adapter hashes those exact parsed bytes against `HEAD:<relPath>` (closing both
 *  `--skip-worktree`/`--assume-unchanged` index tricks and the parse-vs-inspect TOCTOU window).
 *  When `parsedContent` is omitted, the adapter re-reads the file from disk before hashing — this still rejects
 *  `--skip-worktree`/`--assume-unchanged` edits and hiding git clean filters, but reopens the parse-vs-inspect TOCTOU
 *  window between a prior parse and `inspect()`; callers that have already parsed the spec MUST pass the exact parsed
 *  bytes so validation and execution judge the same buffer. */
export interface WorkflowSpecProvenanceReader {
  inspect(specPath: string, parsedContent?: string | Uint8Array): WorkflowSpecProvenance;
}

/** Outbound port reading the operator-owned two-key guarded_exec policy for a rig (adapter: adapters/settings-guarded-exec-policy-reader.ts). */
export interface GuardedExecPolicyReader {
  readForRig(rigName: string | null): GuardedExecPolicy;
}

/** Result of resolving argv[0] to an OS-truth realpath (symlink-resolved) outside the domain. */
export type ExecutableResolutionResult =
  | { readonly ok: true; readonly resolvedPath: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Outbound port resolving argv[0] to its OS-truth realpath (adapter: adapters/node-guarded-executable-resolver.ts). The core
 * judges only the name and the realpath this port returns, never the file's contents: allowlisting a script allowlists its
 * interpreter and whatever the script runs ({@link GUARDED_EXEC_EXECUTABLE_CHECK_SCOPE}).
 */
export interface GuardedExecutableResolver {
  resolve(executable: string): ExecutableResolutionResult;
}

/**
 * What the executable check does NOT judge (workspaces-bo7ji; Jim, 2026-12-19: "Document it now").
 * {@link isAllowedGuardedExecutable} judges argv[0]'s name and its resolved realpath, never the file's contents. A script
 * whose name is not a forbidden one (a `#!/bin/sh` gate, npm's `#!/usr/bin/env node` entry point) therefore passes, and
 * running it runs its interpreter on the script text and on whatever that script reads or starts. Every refusal an operator
 * reads while building `policies.edg.allowed_commands` carries this sentence. A check that means something on a host where
 * seats share the daemon's uid (the executed file and what it reads not writable by a seat) waits for the uid split.
 */
export const GUARDED_EXEC_EXECUTABLE_CHECK_SCOPE =
  "only argv[0]'s name and resolved realpath are checked, never the file's contents: allowlisting a script allowlists its interpreter and whatever the script runs";

/** Fail-closed default executable resolver used when no OS-truth resolver is wired. */
export const FAIL_CLOSED_EXECUTABLE_RESOLVER: GuardedExecutableResolver = {
  resolve: () => ({ ok: false, reason: "executable_resolver_unwired" }),
};

function isAbsoluteExecutablePath(exe: string): boolean {
  return exe.startsWith("/") || /^[A-Za-z]:[\\/]/.test(exe);
}

function normalizedExeBasename(exe: string): string {
  const parts = exe.split(/[\\/]/);
  const rawBase = (parts[parts.length - 1] ?? "").toLowerCase();
  return rawBase.replace(/\.(?:exe|cmd|bat|com|sh)$/i, "");
}

function hasPathConfusion(exe: string): boolean {
  if (exe.length === 0 || exe.includes("\0") || /\s/.test(exe) || GLOB_CHAR_PATTERN.test(exe)) return true;
  if (exe.startsWith("./") || exe.startsWith(".\\") || exe === "." || exe === "..") return true;
  if (exe.startsWith("//") || exe.startsWith("\\\\")) return true;
  if (/^[A-Za-z]:(?![\\/])/.test(exe)) return true;
  if (/[\\/]/.test(exe) && !exe.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(exe)) return true;
  const segments = exe.split(/[\\/]/);
  if (segments.includes("..") || segments.includes(".")) return true;
  return false;
}

/**
 * Whether `exe` (an authored argv[0] or resolved executable path) is free of path confusion, globs, and forbidden shell or
 * interpreter NAMES. It reads no file: a script with an innocent name passes ({@link GUARDED_EXEC_EXECUTABLE_CHECK_SCOPE}).
 */
export function isAllowedGuardedExecutable(exe: string): boolean {
  if (hasPathConfusion(exe)) return false;
  const base = normalizedExeBasename(exe);
  if (base.length === 0) return false;
  if (FORBIDDEN_GUARDED_EXEC_EXECUTABLES.has(base)) return false;
  if (VERSIONED_INTERPRETER_PATTERN.test(base)) return false;
  return true;
}

function parseArgvArray(raw: unknown, label: string): readonly string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`${label} must be a non-empty array of literal strings`);
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const word: unknown = raw[i];
    if (typeof word !== "string" || word.length === 0) {
      throw new Error(`${label}[${String(i)}] must be a non-empty string`);
    }
    if (word.includes("\0")) {
      throw new Error(`${label}[${String(i)}] may not contain NUL`);
    }
    if (GLOB_CHAR_PATTERN.test(word)) {
      throw new Error(`${label}[${String(i)}] may not contain glob or wildcard characters (*, ?, [], {})`);
    }
    out.push(word);
  }
  const executable = out[0];
  if (executable === undefined || !isAllowedGuardedExecutable(executable)) {
    throw new Error(`${label}[0] ("${executable ?? ""}") is forbidden as a guarded_exec executable (shell and interpreter names, relative paths, and globs are refused; ${GUARDED_EXEC_EXECUTABLE_CHECK_SCOPE})`);
  }
  return out;
}

function parseAllowlistEntry(raw: unknown, label: string): GuardedExecAllowedCommand {
  if (Array.isArray(raw)) {
    return { argvPrefix: parseArgvArray(raw, label), allowExtraArgs: false, forbidFlags: [] };
  }
  if (!raw || typeof raw !== "object") {
    throw new Error(`${label} must be an exact argv string array or an { argv_prefix, allow_extra_args?, forbid_flags? } object`);
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_ENTRY_KEYS.has(key)) {
      throw new Error(`${label}.${key} is not a recognized allowlist rule key (allowed: argv_prefix, allow_extra_args, forbid_flags)`);
    }
  }
  const argvPrefix = parseArgvArray(obj["argv_prefix"], `${label}.argv_prefix`);
  const allowExtraRaw = obj["allow_extra_args"];
  if (allowExtraRaw !== undefined && typeof allowExtraRaw !== "boolean") {
    throw new Error(`${label}.allow_extra_args must be a boolean`);
  }
  const allowExtraArgs = allowExtraRaw === true;
  const forbidRaw = obj["forbid_flags"];
  const forbidFlags: string[] = [];
  if (forbidRaw !== undefined) {
    if (!Array.isArray(forbidRaw)) {
      throw new Error(`${label}.forbid_flags must be an array of flag strings`);
    }
    for (let i = 0; i < forbidRaw.length; i += 1) {
      const flag: unknown = forbidRaw[i];
      if (typeof flag !== "string" || flag.length === 0 || flag.includes("\0") || GLOB_CHAR_PATTERN.test(flag)) {
        throw new Error(`${label}.forbid_flags[${String(i)}] must be a non-empty literal flag string without globs or NUL`);
      }
      forbidFlags.push(flag);
    }
  }
  return { argvPrefix, allowExtraArgs, forbidFlags };
}

/**
 * Parse and strictly validate the operator-owned `policies.edg.allowed_commands` JSON setting.
 * Empty string `""` means deny-all (`{}`). Any non-empty string must be a JSON object mapping
 * concrete rig names to validated allowlist entries (no wildcards, no shell or interpreter names). Only argv[0]'s name is
 * judged here, never the file's contents ({@link GUARDED_EXEC_EXECUTABLE_CHECK_SCOPE}).
 *
 * Note on absolute allowlist paths (N3): absolute-path rules are matched strictly against the
 * OS-truth symlink-resolved realpath of `argv[0]`. An absolute allowlist entry that is itself a
 * symlink (for example `/bin/ls` on usr-merge Linux) therefore never matches and fails safe;
 * operators must allowlist the canonical real path (for example `/usr/bin/ls`).
 *
 * Note on git EOL / filter conversions (R3 N2): tracked workspace specs are verified by raw byte
 * identity against their committed `HEAD:<relPath>` git blob (without applying `.gitattributes`
 * filters). Any EOL or clean/smudge filter conversion that causes on-disk bytes to differ from the
 * committed blob (for example `*.yaml text eol=crlf` with CRLF on disk and LF in `HEAD`) fails
 * closed; workspace specs must be stored byte-identical to their committed blob.
 */
export function parseAllowedCommandsConfig(raw: string): GuardedExecAllowlistByRig {
  if (raw === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("Invalid value for policies.edg.allowed_commands: expected empty string or valid JSON object mapping rig names to command allowlists");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid value for policies.edg.allowed_commands: expected a JSON object mapping rig names to command allowlists");
  }
  const out: Record<string, readonly GuardedExecAllowedCommand[]> = {};
  for (const [rigName, entries] of Object.entries(parsed as Record<string, unknown>)) {
    if (rigName.length === 0 || rigName.includes("\0") || GLOB_CHAR_PATTERN.test(rigName) || FORBIDDEN_RIG_KEYS.has(rigName)) {
      throw new Error(`Invalid value for policies.edg.allowed_commands: invalid rig key "${rigName}"`);
    }
    if (!Array.isArray(entries)) {
      throw new Error(`Invalid value for policies.edg.allowed_commands: entries for rig "${rigName}" must be an array`);
    }
    out[rigName] = entries.map((entry, idx) =>
      parseAllowlistEntry(entry, `policies.edg.allowed_commands["${rigName}"][${String(idx)}]`),
    );
  }
  return out;
}

function matchesForbiddenFlag(arg: string, forbidden: string): boolean {
  if (arg === forbidden) return true;
  if (arg.startsWith(`${forbidden}=`)) return true;
  // Short single-dash cluster smuggling check (e.g. "-xe" matching forbidden "-e").
  if (
    forbidden.length === 2 &&
    forbidden.startsWith("-") &&
    !forbidden.startsWith("--") &&
    arg.startsWith("-") &&
    !arg.startsWith("--") &&
    arg.length > 2 &&
    arg.slice(1).includes(forbidden.slice(1))
  ) {
    return true;
  }
  return false;
}

/** Whether `argv` satisfies one normalized allowlist rule (exact or prefix + allowExtraArgs + forbidFlags). */
export function matchesAllowedCommand(argv: readonly string[], rule: GuardedExecAllowedCommand): boolean {
  if (argv.length < rule.argvPrefix.length) return false;
  if (!rule.allowExtraArgs && argv.length !== rule.argvPrefix.length) return false;
  for (let i = 0; i < rule.argvPrefix.length; i += 1) {
    if (argv[i] !== rule.argvPrefix[i]) return false;
  }
  if (rule.allowExtraArgs && rule.forbidFlags.length > 0) {
    for (const arg of argv.slice(rule.argvPrefix.length)) {
      if (rule.forbidFlags.some((flag) => matchesForbiddenFlag(arg, flag))) return false;
    }
  }
  return true;
}

/**
 * Single-owner pure zero-trust evaluator for workflow `guarded_exec` steps (INV-ZERO-TRUST-POLICY).
 * Fails closed unless global opt-in, trusted spec provenance, executable safety, and per-rig allowlist all pass.
 */
export function evaluateGuardedExecPolicy(input: {
  readonly policy: GuardedExecPolicy;
  readonly provenance: WorkflowSpecProvenance;
  readonly argv: readonly string[];
  /** Required OS-resolved realpath of argv[0] (fail-closed when omitted or non-absolute; defends against symlinks to shells/interpreters). */
  readonly resolvedExecutablePath?: string | undefined;
}): GuardedExecPolicyVerdict {
  const { policy, provenance, argv, resolvedExecutablePath } = input;
  if (!policy.enabled) {
    return {
      allowed: false,
      code: "guarded_exec_disabled",
      reason: "guarded_exec is disabled by policy (set policies.edg.guarded_exec_enabled=true and configure policies.edg.allowed_commands for this rig).",
    };
  }
  if (
    !Number.isSafeInteger(policy.maxConcurrency) ||
    policy.maxConcurrency < 1 ||
    policy.maxConcurrency > GUARDED_EXEC_LIMITS.maxConcurrency ||
    !Number.isSafeInteger(policy.maxOutputBytes) ||
    policy.maxOutputBytes < 1_024 ||
    policy.maxOutputBytes > 32_768
  ) {
    return {
      allowed: false,
      code: "invalid_policy_limits",
      reason: `guarded_exec policy limits out of bounds (maxConcurrency=${String(policy.maxConcurrency)}, maxOutputBytes=${String(policy.maxOutputBytes)}).`,
    };
  }
  if (provenance.kind === "untrusted") {
    return {
      allowed: false,
      code: "untrusted_spec_provenance",
      reason: `guarded_exec refused because workflow spec provenance is untrusted (${provenance.reason}); only shipped built-in starters or clean git-tracked specs under <workspace.specs_root>/workflows are allowed.`,
    };
  }
  const executable = argv[0];
  if (executable === undefined || argv.some((w) => typeof w !== "string" || w.length === 0 || w.includes("\0"))) {
    return {
      allowed: false,
      code: "forbidden_executable",
      reason: "guarded_exec argv must be a non-empty array of NUL-free strings.",
    };
  }
  if (!isAllowedGuardedExecutable(executable)) {
    return {
      allowed: false,
      code: "forbidden_executable",
      reason: `guarded_exec executable "${executable}" is forbidden (shell and interpreter names, relative paths, and globs are refused; ${GUARDED_EXEC_EXECUTABLE_CHECK_SCOPE}).`,
    };
  }
  if (typeof resolvedExecutablePath !== "string" || resolvedExecutablePath.length === 0) {
    return {
      allowed: false,
      code: "unresolved_executable",
      reason: `guarded_exec executable "${executable}" could not be resolved to a verified OS realpath (fail-closed; symlinks to shells/interpreters cannot be ruled out without realpath resolution; ${GUARDED_EXEC_EXECUTABLE_CHECK_SCOPE}).`,
    };
  }
  if (!isAbsoluteExecutablePath(resolvedExecutablePath) || !isAllowedGuardedExecutable(resolvedExecutablePath)) {
    return {
      allowed: false,
      code: "forbidden_executable",
      reason: `guarded_exec resolved executable "${resolvedExecutablePath}" targets a forbidden shell/interpreter name or unsafe path (${GUARDED_EXEC_EXECUTABLE_CHECK_SCOPE}).`,
    };
  }
  const resolvedArgv = [resolvedExecutablePath, ...argv.slice(1)];
  const matched = policy.allowedCommands.some((rule) => {
    const ruleExecutable = rule.argvPrefix[0];
    if (ruleExecutable === undefined) return false;
    if (!matchesAllowedCommand(argv, rule)) return false;
    // If the allowlist entry pins an absolute path, require the OS-resolved realpath to match the allowlist entry as well
    // so an allowlisted absolute symlink cannot redirect to a different binary.
    if (isAbsoluteExecutablePath(ruleExecutable)) {
      return matchesAllowedCommand(resolvedArgv, rule);
    }
    return true;
  });
  if (!matched) {
    return {
      allowed: false,
      code: "command_not_allowlisted",
      reason: `guarded_exec command ${JSON.stringify(argv)} (resolved: "${resolvedExecutablePath}") does not match any entry in this rig's policies.edg.allowed_commands allowlist (before adding one: ${GUARDED_EXEC_EXECUTABLE_CHECK_SCOPE}).`,
    };
  }
  return { allowed: true };
}
