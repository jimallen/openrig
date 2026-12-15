// workspaces-q0ygw.5: Pure domain policy for read-only V1 cross-harness `openrig_code_exec`.
// Enforces CoS ruling conditions C1 (host git-config overrides), C2 (git secret denylist & no --no-index),
// C3 (Node --permission argv & stripped env), C4 (workspace containment & secret-file denylist),
// and C5 (closed read-only rigRead verb/flag allowlist, token redaction, 64 KiB cap).
//
// Zero I/O, zero fs/child_process/os/net imports — strictly pure domain (fork-hexagonal-boundary clean).
import path from "node:path";

export const CODE_MODE_LIMITS = {
  minTimeoutMs: 1_000,
  defaultTimeoutMs: 10_000,
  maxTimeoutMs: 30_000,
  maxCodeBytes: 65_536,
  maxOutputBytes: 16_384,
  maxReadBytes: 262_144,
  maxListEntries: 2_000,
  maxGrepMatches: 500,
  maxGrepPatternChars: 256,
  maxGrepLineChars: 400,
  maxGitOutputBytes: 65_536,
  maxRigOutputBytes: 65_536,
  maxBridgeCalls: 64,
} as const;

export const WORKSPACE_SKIP_DIRS: ReadonlySet<string> = new Set([".git", "node_modules"]);

export function isSkippedWorkspaceDir(segment: string): boolean {
  return WORKSPACE_SKIP_DIRS.has(segment);
}

const UTF8_ENCODER = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).length;
}

export function validateCodeModeScript(
  code: unknown,
  maxBytes: number = CODE_MODE_LIMITS.maxCodeBytes,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (typeof code !== "string" || code.trim().length === 0) {
    return { ok: false, reason: "openrig_code_exec requires a non-empty string code parameter" };
  }
  const bytes = utf8ByteLength(code);
  if (bytes > maxBytes) {
    return { ok: false, reason: `openrig_code_exec script exceeds ${String(maxBytes)} byte cap (${String(bytes)} bytes)` };
  }
  return { ok: true };
}

export function validateGrepPattern(
  pattern: unknown,
): { readonly ok: true; readonly regex: RegExp } | { readonly ok: false; readonly reason: string } {
  if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > CODE_MODE_LIMITS.maxGrepPatternChars) {
    return {
      ok: false,
      reason: `invalid_grep_pattern: pattern must be a non-empty string up to ${String(CODE_MODE_LIMITS.maxGrepPatternChars)} chars`,
    };
  }
  try {
    return { ok: true, regex: new RegExp(pattern) };
  } catch (err) {
    return {
      ok: false,
      reason: `invalid_grep_pattern: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function truncateToUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: "", truncated: text.length > 0 };
  if (utf8ByteLength(text) <= maxBytes) return { text, truncated: false };
  // Binary search the largest code-unit prefix whose UTF-8 encoding fits within maxBytes.
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return { text: text.slice(0, lo), truncated: true };
}

/**
 * Authoritative domain ceiling for `openrig_code_exec` result value + logs (HEX-003).
 * Enforced host-side on worker IPC results so `CODE_MODE_LIMITS.maxOutputBytes` cannot be bypassed by worker drift.
 */
export function capCodeModeExecOutput(
  value: unknown,
  rawLogs: readonly string[],
  workerTruncated: boolean,
  maxBytes: number = CODE_MODE_LIMITS.maxOutputBytes,
): { readonly value: unknown; readonly logs: string[]; readonly truncated: boolean } {
  const logs: string[] = [];
  let usedBytes = 0;
  let truncated = workerTruncated;
  for (const entry of rawLogs) {
    const line = String(entry);
    const bytes = utf8ByteLength(line);
    if (usedBytes + bytes <= maxBytes) {
      logs.push(line);
      usedBytes += bytes;
    } else {
      truncated = true;
      const remaining = Math.max(0, maxBytes - usedBytes);
      if (remaining > 0) {
        const sliced = truncateToUtf8Bytes(line, remaining);
        logs.push(sliced.text);
        usedBytes = maxBytes;
      }
      break;
    }
  }
  let safeValue: unknown = value === undefined ? null : value;
  let serialized: string;
  try {
    serialized = JSON.stringify(safeValue) ?? "";
  } catch {
    safeValue = String(safeValue);
    serialized = JSON.stringify(safeValue) ?? "";
  }
  const remainingForValue = Math.max(0, maxBytes - usedBytes);
  if (utf8ByteLength(serialized) > remainingForValue) {
    truncated = true;
    safeValue = truncateToUtf8Bytes(serialized, remainingForValue).text;
  }
  return { value: safeValue, logs, truncated };
}

export function clampCodeModeTimeout(timeoutMs?: number): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) return CODE_MODE_LIMITS.defaultTimeoutMs;
  const rounded = Math.floor(timeoutMs);
  if (rounded < CODE_MODE_LIMITS.minTimeoutMs) return CODE_MODE_LIMITS.minTimeoutMs;
  if (rounded > CODE_MODE_LIMITS.maxTimeoutMs) return CODE_MODE_LIMITS.maxTimeoutMs;
  return rounded;
}

const SAFE_ENV_EXAMPLES = new Set([".env.example", ".env.sample", ".env.template"]);

const SECRET_EXACT_SEGMENTS = new Set([
  ".env",
  ".git",
  "auth.json",
  ".claude.json",
  ".codex",
  ".claude",
  ".openrig",
  ".ssh",
  ".aws",
  ".gnupg",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".docker",
]);

const SECRET_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"];

export function isSecretPathSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (lower.length === 0) return false;
  if (SAFE_ENV_EXAMPLES.has(lower)) return false;
  if (SECRET_EXACT_SEGMENTS.has(lower)) return true;
  if (lower.startsWith(".env.")) return true;
  if (lower.startsWith("id_rsa") || lower.startsWith("id_ed25519") || lower.startsWith("id_ecdsa") || lower.startsWith("id_dsa")) {
    return true;
  }
  if (SECRET_EXTENSIONS.some((ext) => lower.endsWith(ext))) return true;
  if (lower.includes("credentials") || lower.includes("secret")) return true;
  return false;
}

export function isSecretPath(candidatePath: string): boolean {
  if (candidatePath.includes("\0")) return true;
  const normalized = candidatePath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  return segments.some((seg) => isSecretPathSegment(seg));
}

export type PathCheckResult =
  | { readonly ok: true; readonly relativePath: string }
  | { readonly ok: false; readonly code: "invalid_path" | "outside_workspace" | "secret_path_denied"; readonly reason: string };

/**
 * Pure containment + secret-denylist check on a resolved candidate path against a resolved workspace root.
 * Checks BOTH `rawInput` and the resolved relative path so symlink/prefix tricks cannot bypass the denylist.
 */
export function validateWorkspaceRelativePath(
  workspaceRootReal: string,
  candidateReal: string,
  rawInput: string,
): PathCheckResult {
  if (typeof rawInput !== "string" || rawInput.length === 0 || rawInput.includes("\0")) {
    return { ok: false, code: "invalid_path", reason: "path must be a non-empty string without NUL bytes" };
  }
  if (candidateReal.includes("\0") || workspaceRootReal.includes("\0")) {
    return { ok: false, code: "invalid_path", reason: "resolved path contains NUL byte" };
  }
  const root = workspaceRootReal.endsWith(path.sep) && workspaceRootReal.length > 1
    ? workspaceRootReal.slice(0, -1)
    : workspaceRootReal;
  const inside = candidateReal === root || candidateReal.startsWith(root + path.sep);
  if (!inside) {
    return { ok: false, code: "outside_workspace", reason: `path "${rawInput}" resolves outside workspace root` };
  }
  const rel = candidateReal === root ? "." : candidateReal.slice(root.length + 1);
  if (isSecretPath(rawInput) || (rel !== "." && isSecretPath(rel))) {
    return { ok: false, code: "secret_path_denied", reason: `path "${rawInput}" matches secret-file denylist` };
  }
  return { ok: true, relativePath: rel };
}

// ---------------------------------------------------------------------------
// C1 & C2: Read-only git subcommand allowlist, host overrides & secret denylist
// ---------------------------------------------------------------------------

export const ALLOWED_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "branch",
  "merge-base",
  "grep",
]);

interface GitSubcommandFlagPolicy {
  readonly exact: ReadonlySet<string>;
  /** Exact flags that consume the next argv token (validated by valueKind). */
  readonly valueFlags?: Readonly<Record<string, "bounded_int" | "pattern" | "text">>;
  /** Prefix `--flag=<val>` patterns allowed (value checked by valueKind). */
  readonly prefixes?: readonly { readonly prefix: string; readonly kind: "bounded_int" | "text" | "ref_or_path" }[];
  /** Whether positional arguments are refused (e.g., read-only `git branch`). */
  readonly forbidPositionals?: boolean;
}

function isBoundedPositiveInt(raw: string, min: number, max: number): boolean {
  if (!/^\d+$/.test(raw)) return false;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= min && n <= max;
}

/**
 * C2: Closed per-subcommand read-only flag allowlist for `ws.gitRead`.
 * Mirrors C5's closed `ws.rigRead` allowlist: any flag not explicitly listed here is refused fail-closed,
 * shutting down output-framing/heading/context/prefix/color/config/file-reading bypasses.
 */
const GIT_SUBCOMMAND_FLAG_POLICIES: Readonly<Record<string, GitSubcommandFlagPolicy>> = {
  status: {
    exact: new Set([
      "--short", "-s",
      "--porcelain", "--porcelain=v1",
      "--branch", "-b",
      "--ignored=no",
      "-u", "-uno", "-unormal", "-uall",
      "--untracked-files=no", "--untracked-files=normal", "--untracked-files=all",
    ]),
  },
  diff: {
    exact: new Set([
      "--cached", "--staged",
      "--stat", "--numstat", "--shortstat",
      "--name-only", "--name-status", "--summary",
      "--no-renames",
      "--ignore-space-change", "-b",
      "--ignore-all-space", "-w",
      "--no-color",
    ]),
    prefixes: [
      { prefix: "-U", kind: "bounded_int" },
      { prefix: "--unified=", kind: "bounded_int" },
    ],
  },
  log: {
    exact: new Set([
      "--oneline",
      "--stat", "--numstat", "--shortstat",
      "--name-only", "--name-status",
      "-p", "--patch", "--no-patch", "-s",
      "--merges", "--no-merges",
      "--first-parent", "--reverse", "--ancestry-path", "--follow",
      "--no-color",
    ]),
    valueFlags: {
      "-n": "bounded_int",
    },
    prefixes: [
      { prefix: "-n", kind: "bounded_int" },
      { prefix: "--max-count=", kind: "bounded_int" },
      { prefix: "--since=", kind: "text" },
      { prefix: "--after=", kind: "text" },
      { prefix: "--until=", kind: "text" },
      { prefix: "--before=", kind: "text" },
      { prefix: "--author=", kind: "text" },
      { prefix: "--grep=", kind: "text" },
    ],
  },
  show: {
    exact: new Set([
      "--stat", "--numstat", "--shortstat",
      "--name-only", "--name-status",
      "--no-patch", "-s", "--oneline",
      "--no-color",
    ]),
  },
  "rev-parse": {
    exact: new Set([
      "--show-toplevel",
      "--abbrev-ref",
      "--short",
      "--verify",
      "--is-inside-work-tree",
      "--git-common-dir",
      "--show-prefix",
      "--symbolic-full-name",
    ]),
  },
  "ls-files": {
    exact: new Set([
      "--cached", "-c",
      "--modified", "-m",
      "--others", "-o",
      "--exclude-standard",
      "--ignored", "-i",
    ]),
  },
  branch: {
    exact: new Set([
      "--list", "-l",
      "-a", "--all",
      "-r", "--remotes",
      "--show-current",
      "-v", "-vv", "--verbose",
      "--contains", "--no-contains",
      "--merged", "--no-merged",
      "--points-at",
      "--no-color",
    ]),
    prefixes: [
      { prefix: "--sort=", kind: "text" },
      { prefix: "--contains=", kind: "ref_or_path" },
      { prefix: "--no-contains=", kind: "ref_or_path" },
      { prefix: "--merged=", kind: "ref_or_path" },
      { prefix: "--no-merged=", kind: "ref_or_path" },
      { prefix: "--points-at=", kind: "ref_or_path" },
    ],
    forbidPositionals: true,
  },
  "merge-base": {
    exact: new Set([
      "--is-ancestor",
      "--all",
      "--fork-point",
    ]),
  },
  grep: {
    exact: new Set([
      "-n", "--line-number",
      "-i", "--ignore-case",
      "-F", "--fixed-strings",
      "-E", "--extended-regexp",
      "-w", "--word-regexp",
      "-c", "--count",
      "-v", "--invert-match",
      "--no-color",
    ]),
    valueFlags: {
      "-e": "pattern",
    },
    prefixes: [
      { prefix: "--max-count=", kind: "bounded_int" },
    ],
  },
};

/**
 * C1 & C2: Mandatory host `-c` overrides prepended before every gitRead subcommand so repo `.git/config`
 * cannot execute programs OR alter diff/grep/color framing to defeat secret-path filtering.
 */
export const GIT_HOST_SAFETY_OVERRIDES: readonly string[] = [
  "-c", "core.fsmonitor=",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.pager=cat",
  "-c", "core.sshCommand=/bin/false",
  "-c", "core.attributesfile=/dev/null",
  "-c", "core.autocrlf=false",
  "-c", "color.ui=never",
  "-c", "diff.external=",
  "-c", "diff.textconv=",
  "-c", "diff.noprefix=false",
  "-c", "diff.mnemonicPrefix=false",
  "-c", "grep.heading=false",
  "-c", "grep.break=false",
  "-c", "grep.lineNumber=false",
  "-c", "grep.fallbackToNoIndex=false",
  "-c", "credential.helper=",
  "-c", "protocol.ext.allow=never",
  "-c", "filter.lfs.clean=cat",
  "-c", "filter.lfs.smudge=cat",
  "-c", "filter.lfs.process=",
];

const GIT_NO_EXT_DIFF_SUBCOMMANDS: ReadonlySet<string> = new Set(["diff", "log", "show"]);
const GIT_NO_COLOR_SUBCOMMANDS: ReadonlySet<string> = new Set(["diff", "log", "show", "grep"]);

export type GitValidationResult =
  | { readonly ok: true; readonly subcommand: string; readonly safeArgv: readonly string[] }
  | { readonly ok: false; readonly code: "git_arg_denied" | "git_secret_denied"; readonly reason: string };

function checkGitPathOrObjectSpec(arg: string): { ok: true } | { ok: false; code: "git_arg_denied" | "git_secret_denied"; reason: string } {
  if (arg.includes("\0")) {
    return { ok: false, code: "git_arg_denied", reason: "git argument contains NUL byte" };
  }
  // C2: forbid reflog/peel expressions (`@{...}`, `^{...}`) whose embedded colons/search syntax can mask `:.env` or dereference blobs.
  if (arg.includes("@{") || arg.includes("^{")) {
    return { ok: false, code: "git_arg_denied", reason: `git reflog/peel expression "${arg}" is refused` };
  }
  // Check absolute path escapes or parent traversal.
  if (arg.startsWith("/") || arg.startsWith("~") || /(^|[/\\])\.\.([/\\]|$)/.test(arg)) {
    return { ok: false, code: "git_arg_denied", reason: `git path argument "${arg}" escapes workspace root` };
  }
  if (isSecretPath(arg)) {
    return { ok: false, code: "git_secret_denied", reason: `git argument "${arg}" targets a denied secret path` };
  }
  // C2: inspect `<rev>:<path>`, `:0:<path>`, `:(magic)<path>`, and every colon-delimited suffix.
  if (arg.includes(":")) {
    // Handle git pathspec magic like `:(glob).env` or `:(top,icase)auth.json` or `:0:.env` or `HEAD:.env`.
    const candidates: string[] = [];
    const magicMatch = /^:\([^)]*\)(.*)$/.exec(arg);
    if (magicMatch) {
      candidates.push(magicMatch[1] ?? "");
    } else {
      const stageMatch = /^:[0-3]:(.*)$/.exec(arg);
      if (stageMatch) {
        candidates.push(stageMatch[1] ?? "");
      } else {
        const firstColon = arg.indexOf(":");
        candidates.push(arg.slice(firstColon + 1));
        const lastColon = arg.lastIndexOf(":");
        if (lastColon !== firstColon) {
          candidates.push(arg.slice(lastColon + 1));
        }
      }
    }
    for (const pathPart of candidates) {
      if (pathPart.startsWith("/") || /(^|[/\\])\.\.([/\\]|$)/.test(pathPart)) {
        return { ok: false, code: "git_arg_denied", reason: `git object/path spec "${arg}" escapes workspace root` };
      }
      if (pathPart.length > 0 && isSecretPath(pathPart)) {
        return { ok: false, code: "git_secret_denied", reason: `git object/path spec "${arg}" targets a denied secret path` };
      }
    }
  }
  return { ok: true };
}

export function validateReadOnlyGitArgs(args: readonly string[]): GitValidationResult {
  if (args.length === 0) {
    return { ok: false, code: "git_arg_denied", reason: "gitRead requires a non-empty argument array" };
  }
  for (const arg of args) {
    if (typeof arg !== "string" || arg.length === 0 || arg.includes("\0")) {
      return { ok: false, code: "git_arg_denied", reason: "gitRead arguments must be non-empty strings without NUL bytes" };
    }
  }
  const subcommand = args[0]!;
  if (subcommand.startsWith("-")) {
    return { ok: false, code: "git_arg_denied", reason: `global git option "${subcommand}" before subcommand is not allowed` };
  }
  if (!ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
    return { ok: false, code: "git_arg_denied", reason: `git subcommand "${subcommand}" is not in the read-only allowlist` };
  }
  const policy = GIT_SUBCOMMAND_FLAG_POLICIES[subcommand];
  if (!policy) {
    return { ok: false, code: "git_arg_denied", reason: `git subcommand "${subcommand}" has no read-only flag policy` };
  }

  const rest = args.slice(1);
  const normalizedRest: string[] = [];
  let afterDoubleDash = false;
  let sawGrepPattern = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--") {
      afterDoubleDash = true;
      normalizedRest.push(arg);
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-")) {
      if (policy.exact.has(arg)) {
        normalizedRest.push(arg);
        continue;
      }

      const valueKind = policy.valueFlags?.[arg];
      if (valueKind) {
        const next = rest[i + 1];
        if (next === undefined || next.length === 0) {
          return { ok: false, code: "git_arg_denied", reason: `git flag "${arg}" requires a value` };
        }
        if (valueKind === "bounded_int" && !isBoundedPositiveInt(next, 1, 200)) {
          return { ok: false, code: "git_arg_denied", reason: `git flag "${arg}" requires an integer between 1 and 200` };
        }
        if (valueKind === "pattern") {
          sawGrepPattern = true;
        }
        normalizedRest.push(arg, next);
        i += 1;
        continue;
      }

      const matchedPrefix = policy.prefixes?.find((p) => arg.length > p.prefix.length && arg.startsWith(p.prefix));
      if (matchedPrefix) {
        const val = arg.slice(matchedPrefix.prefix.length);
        if (matchedPrefix.kind === "bounded_int") {
          const min = matchedPrefix.prefix === "-U" || matchedPrefix.prefix === "--unified=" ? 0 : 1;
          const max = matchedPrefix.prefix === "-U" || matchedPrefix.prefix === "--unified=" ? 20 : 200;
          if (!isBoundedPositiveInt(val, min, max)) {
            return { ok: false, code: "git_arg_denied", reason: `git flag "${arg}" value must be an integer between ${String(min)} and ${String(max)}` };
          }
        } else if (matchedPrefix.kind === "ref_or_path") {
          const valCheck = checkGitPathOrObjectSpec(val);
          if (!valCheck.ok) return valCheck;
        }
        normalizedRest.push(arg);
        continue;
      }

      return { ok: false, code: "git_arg_denied", reason: `git ${subcommand} flag "${arg}" is not in the read-only allowlist` };
    } else {
      if (policy.forbidPositionals) {
        return { ok: false, code: "git_arg_denied", reason: `positional argument "${arg}" is not allowed for read-only git ${subcommand}` };
      }
      // For `git grep`, the first positional before `--` (when no `-e` pattern was given yet) is the search pattern.
      if (subcommand === "grep" && !afterDoubleDash && !sawGrepPattern) {
        sawGrepPattern = true;
        normalizedRest.push(arg);
        continue;
      }
      const pathCheck = checkGitPathOrObjectSpec(arg);
      if (!pathCheck.ok) return pathCheck;
      // C2: prevent raw blob OID exfiltration across `show`, `diff`, and `grep`.
      // - `show`: bare object/ref args peel to `^{commit}` (validated `<rev>:<non-secret-path>` stays intact).
      // - `diff` / `grep`: forbid `:` blob specs before `--` and peel bare rev/range args to `^{tree}` so raw blob OIDs fail closed in git.
      if (subcommand === "show" && !afterDoubleDash && !arg.includes(":")) {
        normalizedRest.push(peelGitRevOrRange(arg, "commit"));
      } else if ((subcommand === "diff" || subcommand === "grep") && !afterDoubleDash) {
        if (arg.includes(":")) {
          return { ok: false, code: "git_arg_denied", reason: `git ${subcommand} object spec "${arg}" before "--" is refused; pass paths after "--"` };
        }
        normalizedRest.push(peelGitRevOrRange(arg, "tree"));
      } else {
        normalizedRest.push(arg);
      }
    }
  }

  // Assemble host-hardened argv (C1/C2): host -c overrides -> subcommand -> --no-ext-diff --no-textconv --no-color -> validated user args.
  const subSafetyFlags: string[] = [];
  if (GIT_NO_EXT_DIFF_SUBCOMMANDS.has(subcommand)) {
    subSafetyFlags.push("--no-ext-diff", "--no-textconv");
  }
  if (GIT_NO_COLOR_SUBCOMMANDS.has(subcommand)) {
    subSafetyFlags.push("--no-color");
  }
  const safeArgv = [...GIT_HOST_SAFETY_OVERRIDES, subcommand, ...subSafetyFlags, ...normalizedRest];
  return { ok: true, subcommand, safeArgv };
}

/** Strip ANSI CSI/OSC escape sequences (defense in depth so color escapes can never evade header/path checks). */
function stripAnsiEscapes(text: string): string {
  if (!text.includes(String.fromCharCode(27))) return text;
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 27 && i + 1 < text.length && text[i + 1] === "[") {
      i += 2;
      while (i < text.length) {
        const ch = text.charCodeAt(i);
        i += 1;
        if (ch >= 0x40 && ch <= 0x7e) break;
      }
      continue;
    }
    out += text[i]!;
    i += 1;
  }
  return out;
}

function unquoteGitPath(raw: string): string {
  let s = stripAnsiEscapes(raw).trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s.slice(1, -1);
  }
  if (/^[abciwo]\//.test(s)) {
    s = s.slice(2);
  }
  return s;
}

function isSecretGitDiffHeader(line: string): boolean {
  // Matches `diff --git a/<p1> b/<p2>`, `diff --cc <p>`, `diff --combined <p>`.
  if (line.startsWith("diff --git ")) {
    const rest = line.slice("diff --git ".length).trim();
    const tokens = rest.match(/"[^"]*"|\S+/g) ?? [];
    return tokens.some((tok) => {
      const cleaned = unquoteGitPath(tok);
      return cleaned.length > 0 && isSecretPath(cleaned);
    });
  }
  if (line.startsWith("diff --cc ") || line.startsWith("diff --combined ")) {
    const rest = line.replace(/^diff --(?:cc|combined)\s+/, "").trim();
    const cleaned = unquoteGitPath(rest);
    return cleaned.length > 0 && isSecretPath(cleaned);
  }
  return false;
}

function isSecretDiffFileLine(line: string): boolean {
  if (line.startsWith("--- ") || line.startsWith("+++ ")) {
    const target = unquoteGitPath(line.slice(4).split("\t")[0] ?? "");
    return target.length > 0 && target !== "/dev/null" && isSecretPath(target);
  }
  // `--stat` lines: ` .env | 1 +`
  const statMatch = /^\s*([^|\s][^|]*?)\s+\|\s+/.exec(line);
  if (statMatch) {
    const p = unquoteGitPath(statMatch[1] ?? "");
    if (p.length > 0 && isSecretPath(p)) return true;
  }
  // `--numstat` lines: `1\t0\t.env` or `-\t-\t.env`
  if (/^(?:\d+|-)\t(?:\d+|-)\t/.test(line)) {
    const fields = line.split("\t").slice(2);
    if (fields.some((f) => isSecretPath(unquoteGitPath(f)))) return true;
  }
  // `--name-status` / `--raw` lines: `M\t.env` or `R100\told\t.env`
  if (/^[ACDMRTUXB]\d*\t/.test(line) || /^:\d{6}\s+\d{6}\s+/.test(line)) {
    const fields = line.split("\t").slice(1);
    if (fields.some((f) => isSecretPath(unquoteGitPath(f)))) return true;
  }
  // `--name-only` single path line: e.g. `.env` or `dir/.env`
  const trimmed = line.trim();
  if (trimmed.length > 0 && !trimmed.includes(" ") && isSecretPath(unquoteGitPath(trimmed))) {
    return true;
  }
  return false;
}

/**
 * C2: Filter `ws.gitRead` stdout so tracked secret files cannot leak through `grep`, `ls-files`, `status`,
 * `diff`, `show`, or `log` (stripping ANSI escapes, dropping NUL-framed or non-canonical grep lines, and
 * stripping secret-file diff blocks + stat/numstat/name-only/name-status lines).
 */
export function filterGitOutputSecretPaths(subcommand: string, stdout: string): string {
  const rawLines = stdout.split("\n");
  const filtered: string[] = [];

  if (subcommand === "diff" || subcommand === "show" || subcommand === "log") {
    let inSecretDiffBlock = false;
    for (const rawLine of rawLines) {
      if (rawLine.includes("\0")) continue;
      const line = stripAnsiEscapes(rawLine);
      if (/^commit [0-9a-f]{7,64}\b/.test(line)) {
        inSecretDiffBlock = false;
        filtered.push(line);
        continue;
      }
      if (line.startsWith("diff --git ") || line.startsWith("diff --cc ") || line.startsWith("diff --combined ")) {
        inSecretDiffBlock = isSecretGitDiffHeader(line);
        if (!inSecretDiffBlock) filtered.push(line);
        continue;
      }
      if (inSecretDiffBlock) continue;
      if (line.startsWith("--- ") || line.startsWith("+++ ")) {
        if (isSecretDiffFileLine(line)) {
          inSecretDiffBlock = true;
          continue;
        }
        filtered.push(line);
        continue;
      }
      if (isSecretDiffFileLine(line)) continue;
      filtered.push(line);
    }
    return redactSecretTokens(filtered.join("\n"));
  }

  if (subcommand !== "grep" && subcommand !== "ls-files" && subcommand !== "status") {
    return redactSecretTokens(stripAnsiEscapes(stdout));
  }

  for (const rawLine of rawLines) {
    if (rawLine.includes("\0")) continue;
    const line = stripAnsiEscapes(rawLine);
    if (subcommand === "ls-files") {
      // Strip optional `<mode> <oid> <stage>\t` prefix (defense in depth) before checking secret paths.
      const tabIdx = line.lastIndexOf("\t");
      const pathCandidate = tabIdx !== -1 ? line.slice(tabIdx + 1) : line;
      const cleaned = unquoteGitPath(pathCandidate);
      if (cleaned.length > 0 && isSecretPath(cleaned)) continue;
      filtered.push(line);
      continue;
    }
    if (subcommand === "status") {
      const trimmed = line.trim();
      const parts = trimmed.split(/\s+/);
      const last = unquoteGitPath(parts[parts.length - 1] ?? "");
      if (last.length > 0 && isSecretPath(last)) continue;
      filtered.push(line);
      continue;
    }
    // `git grep`: canonical `<path>:<content>`, `<path>:<line>:<content>`, or `<rev>:<path>:<line>:<content>`.
    // Fail closed: drop any non-empty line without a `:` delimiter, whose first field is a bare line number,
    // or where ANY colon-delimited prefix segment before the matched content hits the secret denylist.
    if (line.length === 0) {
      filtered.push(line);
      continue;
    }
    const firstColon = line.indexOf(":");
    if (firstColon <= 0) continue;
    const firstPart = unquoteGitPath(line.slice(0, firstColon));
    if (/^\d+$/.test(firstPart)) continue;
    const colonParts = line.split(":");
    // Check up to the first 4 prefix segments (covers `<rev>:<path>:<line>:...` and timestamped refs).
    const prefixLimit = Math.min(colonParts.length - 1, 4);
    let hitSecret = false;
    for (let idx = 0; idx < prefixLimit; idx++) {
      const seg = unquoteGitPath(colonParts[idx] ?? "");
      if (seg.length > 0 && isSecretPath(seg)) {
        hitSecret = true;
        break;
      }
    }
    if (hitSecret) continue;
    filtered.push(line);
  }
  return redactSecretTokens(filtered.join("\n"));
}

// ---------------------------------------------------------------------------
// C5: Closed read-only `ws.rigRead(args)` verb & flag allowlist + redaction
// ---------------------------------------------------------------------------

export type RigValidationResult =
  | { readonly ok: true; readonly verb: string; readonly safeArgv: readonly string[] }
  | { readonly ok: false; readonly code: "rig_arg_denied"; readonly reason: string };

function parseBoundedLimit(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 && n <= 50 ? n : null;
}

function rejectUnsafeValue(val: string): boolean {
  return val.length === 0 || val.length > 200 || val.includes("\0") || val.startsWith("-");
}

export function validateReadOnlyRigArgs(args: readonly string[]): RigValidationResult {
  if (args.length === 0) {
    return { ok: false, code: "rig_arg_denied", reason: "rigRead requires a non-empty argument array" };
  }
  for (const a of args) {
    if (typeof a !== "string" || a.length === 0 || a.includes("\0")) {
      return { ok: false, code: "rig_arg_denied", reason: "rigRead arguments must be non-empty strings without NUL bytes" };
    }
    if (a === "--file" || a === "-f" || a.startsWith("--file=")) {
      return { ok: false, code: "rig_arg_denied", reason: `rigRead refuses file flag "${a}"` };
    }
  }

  const [v0, v1] = args;

  // 1. `ps` [--rig <ref>] [--all]
  if (v0 === "ps") {
    const out = ["ps"];
    for (let i = 1; i < args.length; i++) {
      const flag = args[i]!;
      if (flag === "--all") {
        out.push("--all");
      } else if (flag === "--rig") {
        const val = args[++i];
        if (!val || rejectUnsafeValue(val)) return { ok: false, code: "rig_arg_denied", reason: "ps --rig requires a valid rig ref" };
        out.push("--rig", val);
      } else {
        return { ok: false, code: "rig_arg_denied", reason: `ps flag "${flag}" is not allowed` };
      }
    }
    out.push("--json");
    return { ok: true, verb: "ps", safeArgv: out };
  }

  // 2. `seat status <seatRef>`
  if (v0 === "seat" && v1 === "status") {
    if (args.length !== 3 || rejectUnsafeValue(args[2]!)) {
      return { ok: false, code: "rig_arg_denied", reason: "seat status requires exactly one <seatRef> argument" };
    }
    return { ok: true, verb: "seat status", safeArgv: ["seat", "status", args[2]!, "--json"] };
  }

  // 3. `queue list` [--to <session>] [--state <state>] [--limit <1..50>]
  if (v0 === "queue" && v1 === "list") {
    const out = ["queue", "list"];
    for (let i = 2; i < args.length; i++) {
      const flag = args[i]!;
      if (flag === "--to" || flag === "--state") {
        const val = args[++i];
        if (!val || rejectUnsafeValue(val)) return { ok: false, code: "rig_arg_denied", reason: `queue list ${flag} requires a value` };
        out.push(flag, val);
      } else if (flag === "--limit") {
        const val = args[++i];
        const parsed = val ? parseBoundedLimit(val) : null;
        if (parsed === null) return { ok: false, code: "rig_arg_denied", reason: "queue list --limit must be an integer 1..50" };
        out.push("--limit", String(parsed));
      } else {
        return { ok: false, code: "rig_arg_denied", reason: `queue list flag "${flag}" is not allowed` };
      }
    }
    out.push("--json");
    return { ok: true, verb: "queue list", safeArgv: out };
  }

  // 4. `queue transitions <qitemId>` [--limit <1..50>]
  if (v0 === "queue" && v1 === "transitions") {
    const qitemId = args[2];
    if (!qitemId || rejectUnsafeValue(qitemId)) {
      return { ok: false, code: "rig_arg_denied", reason: "queue transitions requires a <qitemId> argument" };
    }
    const out = ["queue", "transitions", qitemId];
    for (let i = 3; i < args.length; i++) {
      const flag = args[i]!;
      if (flag === "--limit") {
        const val = args[++i];
        const parsed = val ? parseBoundedLimit(val) : null;
        if (parsed === null) return { ok: false, code: "rig_arg_denied", reason: "queue transitions --limit must be an integer 1..50" };
        out.push("--limit", String(parsed));
      } else {
        return { ok: false, code: "rig_arg_denied", reason: `queue transitions flag "${flag}" is not allowed` };
      }
    }
    out.push("--json");
    return { ok: true, verb: "queue transitions", safeArgv: out };
  }

  // 5. `graph inspect <graphId>`
  if (v0 === "graph" && v1 === "inspect") {
    if (args.length !== 3 || rejectUnsafeValue(args[2]!)) {
      return { ok: false, code: "rig_arg_denied", reason: "graph inspect requires exactly one <graphId> argument" };
    }
    return { ok: true, verb: "graph inspect", safeArgv: ["graph", "inspect", args[2]!, "--json"] };
  }

  // 6. `workflow inspect <instanceId>`
  if (v0 === "workflow" && v1 === "inspect") {
    if (args.length !== 3 || rejectUnsafeValue(args[2]!)) {
      return { ok: false, code: "rig_arg_denied", reason: "workflow inspect requires exactly one <instanceId> argument" };
    }
    return { ok: true, verb: "workflow inspect", safeArgv: ["workflow", "inspect", args[2]!, "--json"] };
  }

  // 7. `usage` [--rig <ref>] [--since <window>]
  if (v0 === "usage") {
    const out = ["usage"];
    for (let i = 1; i < args.length; i++) {
      const flag = args[i]!;
      if (flag === "--rig" || flag === "--since") {
        const val = args[++i];
        if (!val || rejectUnsafeValue(val)) return { ok: false, code: "rig_arg_denied", reason: `usage ${flag} requires a value` };
        out.push(flag, val);
      } else {
        return { ok: false, code: "rig_arg_denied", reason: `usage flag "${flag}" is not allowed` };
      }
    }
    out.push("--json");
    return { ok: true, verb: "usage", safeArgv: out };
  }

  return { ok: false, code: "rig_arg_denied", reason: `rig verb "${args.slice(0, 2).join(" ")}" is not in the read-only allowlist` };
}

/** C5: Redact bearer tokens, API keys, private key blocks, and credential JSON fields from rigRead responses. */
export function redactSecretTokens(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/(Authorization\s*:\s*Bearer\s+)[^\s"',}]+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/g, "$1[REDACTED]")
    .replace(/(OPENRIG_AUTH_TOKEN\s*[=:]\s*)[^\s"',}]+/gi, "$1[REDACTED]")
    .replace(/\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED_TOKEN]")
    .replace(/("(?:token|authToken|auth_token|apiKey|api_key|secret|password|authorization)"\s*:\s*")([^"]*)(")/gi, "$1[REDACTED]$3");
}

export function truncateUtf8Output(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean; readonly totalBytes: number } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) {
    return { text, truncated: false, totalBytes: buf.length };
  }
  const sliced = buf.subarray(0, maxBytes).toString("utf8");
  return { text: sliced, truncated: true, totalBytes: buf.length };
}

// ---------------------------------------------------------------------------
// C3: Worker Node --permission args & stripped environment builders
// ---------------------------------------------------------------------------

function peelGitRevOrRange(arg: string, peel: "commit" | "tree"): string {
  const dots = arg.includes("...") ? "..." : arg.includes("..") ? ".." : null;
  if (!dots) return `${arg}^{${peel}}`;
  const idx = arg.indexOf(dots);
  const left = arg.slice(0, idx);
  const right = arg.slice(idx + dots.length);
  const peeledLeft = left.length > 0 ? `${left}^{${peel}}` : "";
  const peeledRight = right.length > 0 ? `${right}^{${peel}}` : "";
  return `${peeledLeft}${dots}${peeledRight}`;
}

/**
 * C3: Build the exact argv for launching the isolated worker under Node's `--permission` model.
 * - `--disallow-code-generation-from-strings`: blocks host-realm `Function`/`eval` escapes while `vm.Script` remains functional.
 * - `--allow-fs-read=${workerScriptReal}` ONLY (zero workspace fs-read — all `ws.*` reads execute on the parent host over IPC).
 * - Never grants `--allow-fs-write`, `--allow-child-process`, `--allow-worker`, or `--allow-addons`.
 */
export function buildWorkerPermissionArgs(workerScriptReal: string): readonly string[] {
  return [
    "--max-old-space-size=128",
    "--disallow-code-generation-from-strings",
    "--permission",
    `--allow-fs-read=${workerScriptReal}`,
    workerScriptReal,
  ];
}

export function buildWorkerStrippedEnv(): Readonly<Record<string, string>> {
  return {
    NODE_ENV: "production",
    LC_ALL: "C",
    TZ: "UTC",
  };
}

export function buildSafeGitEnv(): Readonly<Record<string, string>> {
  return {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_PAGER: "cat",
    GIT_ASKPASS: "/bin/false",
    GIT_SSH_COMMAND: "/bin/false",
    GIT_EXTERNAL_DIFF: "",
    LC_ALL: "C",
    TZ: "UTC",
    PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
  };
}
