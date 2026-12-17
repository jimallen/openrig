// workspaces-q0ygw.5: Pure domain policy for read-only V1 cross-harness `openrig_code_exec`.
// Enforces CoS ruling conditions C3 (isolated worker sandbox grant & stripped environment policy),
// C4 (workspace containment & secret-file denylist), and C5 (closed read-only rigRead verb/flag allowlist,
// token redaction, 64 KiB cap). Read-only git reading is deferred to a dedicated follow-on unit.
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
  maxRigOutputBytes: 65_536,
  /** q0ygw.9b: stdout cap for the in-process git reader bridge (bounded like the rig bridge). */
  maxGitOutputBytes: 65_536,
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
    const rawEntry: unknown = entry;
    const line = String(rawEntry);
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
  const stringifyOrUndefined = (input: unknown): string | undefined => JSON.stringify(input);
  let safeValue: unknown = value === undefined ? null : value;
  let serialized: string;
  try {
    serialized = stringifyOrUndefined(safeValue) ?? "";
  } catch {
    safeValue = String(safeValue);
    serialized = stringifyOrUndefined(safeValue) ?? "";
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
  isDenied: (candidatePath: string) => boolean = isSecretPath,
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
  if (isDenied(rawInput) || (rel !== "." && isDenied(rel))) {
    return { ok: false, code: "secret_path_denied", reason: `path "${rawInput}" matches secret-file denylist` };
  }
  return { ok: true, relativePath: rel };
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
      const flag = args[i];
      if (flag === undefined) break;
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
    const seatRef = args[2];
    if (args.length !== 3 || seatRef === undefined || rejectUnsafeValue(seatRef)) {
      return { ok: false, code: "rig_arg_denied", reason: "seat status requires exactly one <seatRef> argument" };
    }
    return { ok: true, verb: "seat status", safeArgv: ["seat", "status", seatRef, "--json"] };
  }

  // 3. `queue list` [--to <session>] [--state <state>] [--limit <1..50>]
  if (v0 === "queue" && v1 === "list") {
    const out = ["queue", "list"];
    for (let i = 2; i < args.length; i++) {
      const flag = args[i];
      if (flag === undefined) break;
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
      const flag = args[i];
      if (flag === undefined) break;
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
    const graphId = args[2];
    if (args.length !== 3 || graphId === undefined || rejectUnsafeValue(graphId)) {
      return { ok: false, code: "rig_arg_denied", reason: "graph inspect requires exactly one <graphId> argument" };
    }
    return { ok: true, verb: "graph inspect", safeArgv: ["graph", "inspect", graphId, "--json"] };
  }

  // 6. `workflow inspect <instanceId>`
  if (v0 === "workflow" && v1 === "inspect") {
    const instanceId = args[2];
    if (args.length !== 3 || instanceId === undefined || rejectUnsafeValue(instanceId)) {
      return { ok: false, code: "rig_arg_denied", reason: "workflow inspect requires exactly one <instanceId> argument" };
    }
    return { ok: true, verb: "workflow inspect", safeArgv: ["workflow", "inspect", instanceId, "--json"] };
  }

  // 7. `usage` [--rig <ref>] [--since <window>]
  if (v0 === "usage") {
    const out = ["usage"];
    for (let i = 1; i < args.length; i++) {
      const flag = args[i];
      if (flag === undefined) break;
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
// C3: Worker sandbox & environment grant policy (pure domain — runtime flags live in the adapter)
// ---------------------------------------------------------------------------

export interface WorkerSandboxGrant {
  readonly heapLimitMb: 128;
  readonly permissionModel: "enforced";
  readonly codeGenerationFromStrings: "disallow";
  readonly fsReadPaths: readonly [string];
  readonly fsWrite: "deny";
  readonly childProcess: "deny";
  readonly workerThreads: "deny";
  readonly nativeAddons: "deny";
  readonly workerEntrypoint: string;
}

export interface WorkerEnvironmentGrant {
  readonly environment: "production";
  readonly locale: "C";
  readonly timezone: "UTC";
}

/**
 * C3: State the isolated worker's capability grant in pure domain terms.
 * - `codeGenerationFromStrings: "disallow"` blocks host-realm dynamic code-from-string escapes.
 * - `fsReadPaths` contains ONLY `workerScriptPath` (zero workspace fs-read — all `ws.*` reads execute on the parent host over IPC).
 * - Write access, child processes, worker threads, and native addons are all explicitly denied.
 * - Documented C3 residual: the runtime permission model does not gate network sockets or same-UID OS process
 *   signaling (threat-line class 1); a process-level escape past Layer 1 would retain those two primitives until
 *   hard timeout / process-group teardown fires.
 */
export function buildWorkerSandboxGrant(workerScriptPath: string): WorkerSandboxGrant {
  return {
    heapLimitMb: 128,
    permissionModel: "enforced",
    codeGenerationFromStrings: "disallow",
    fsReadPaths: [workerScriptPath],
    fsWrite: "deny",
    childProcess: "deny",
    workerThreads: "deny",
    nativeAddons: "deny",
    workerEntrypoint: workerScriptPath,
  };
}

export function buildWorkerEnvironmentGrant(): WorkerEnvironmentGrant {
  return {
    environment: "production",
    locale: "C",
    timezone: "UTC",
  };
}

