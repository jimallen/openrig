import { setOff, shellWord } from "./active-occupant.js";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync, statSync, type Stats } from "node:fs";
import nodePath from "node:path";
import { parse as parseToml } from "smol-toml";
import type { HostEnvironment } from "./host-environment.js";
import { otherInstallSpecsRoot, runningShippedSpecsRoot } from "./builtin-startup-files.js";

/**
 * Per-member Codex MCP servers (`mcp_servers` on a codex member of a rig spec).
 *
 * The spec DECLARES a server; no seat runs it until one seat instance is switched on
 * (`rig seat set-mcp`). This module owns the one shape every surface agrees on: what a
 * declaration may contain (validated at spec load, again at the switch, again before a
 * launch renders it), and where its executable may live.
 *
 * Only a stdio server with a fixed command line is accepted: a SPEC may set command, args,
 * enabled_tools (required) and two timeouts, and nothing else (env, env_vars, url, headers, cwd and
 * the other Codex server keys are refused).
 *
 * That is a statement about the spec, not by itself about what Codex runs. Codex MERGES a `-c
 * mcp_servers.<name>={...}` override with a same-named server defined in any other config layer (the
 * shared config.toml, a trusted project's `.codex/config.toml`, a selected profile); measured by the
 * security review of 97aa027b: an `env` and `cwd` from the shared file reached the declared server.
 * So every launch also refuses a server whose NAME is already defined in one of those layers
 * (codexConfigServerNames; names only, values are never kept).
 */
export interface CodexMcpServerDeclaration {
  command: string;
  args: string[];
  enabledTools: string[];
  startupTimeoutSec?: number;
  toolTimeoutSec?: number;
}

export type CodexMcpServers = Record<string, CodexMcpServerDeclaration>;

export const MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const ALLOWED_KEYS = ["command", "args", "enabled_tools", "startup_timeout_sec", "tool_timeout_sec"] as const;
/** Codex server keys a spec may not set, named so the refusal says why. */
export const REFUSED_MCP_KEYS = ["env", "env_vars", "url", "bearer_token_env_var", "http_headers", "env_http_headers", "cwd"] as const;
/** Seconds. Below one second Codex rounds a startup timeout to 0 (measured by the security review:
 *  5e-324 arrived as startup_timeout_sec 0), so tiny and denormal values are refused, not just <= 0. */
const MIN_TIMEOUT_SEC = 1;
const MAX_TIMEOUT_SEC = 3600;
/** OpenRig proves a running Codex's identity from its `ps` line, which flattens argv on whitespace
 *  (native-process-lineage tokens). The rendered `-c` value must stay ONE token there, or the resume
 *  token after it would be misread; so no declared string may contain whitespace. */
const NO_WHITESPACE = "must not contain whitespace (a seat's process line must split back into the arguments it was launched with)";

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Text Codex receives byte for byte and an operator can read: no control characters (C0, DEL, C1),
 *  no format characters (bidi overrides, zero-width, BOM, soft hyphen), no line or paragraph separators
 *  (U+2028/2029), no private-use code points and no lone surrogates. What remains needs nothing but
 *  JSON's escapes to be a TOML basic string. */
const NON_PRINTING = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}]/u;
function cleanText(value: string): boolean {
  return !NON_PRINTING.test(value);
}

/** A server name that is also a property of every object (`__proto__`, `constructor`, `toString`, ...)
 *  would be lost or hijack an ordinary object map; it is refused outright. */
export function isPrototypeName(name: string): boolean {
  return name === "__proto__" || Object.prototype.hasOwnProperty.call(Object.prototype, name);
}

/** Shape errors for one member's `mcp_servers` block (empty = valid). Reads nothing from disk. */
export function validateMcpServersBlock(raw: unknown, runtime: unknown, prefix: string): string[] {
  const at = `${prefix}.mcp_servers`;
  if (!isMapping(raw)) return [`${at}: must be a mapping of server name to server`];
  const errors: string[] = [];
  if (runtime !== "codex") errors.push(`${at}: only valid when runtime is "codex"`);
  const names = Object.keys(raw);
  if (names.length === 0) errors.push(`${at}: must declare at least one server (omit the key instead)`);
  for (const name of names) {
    const sp = `${at}.${name}`;
    if (!MCP_SERVER_NAME.test(name)) errors.push(`${at}: server name "${name}" must be 1-64 letters, digits, underscores or hyphens`);
    else if (isPrototypeName(name)) errors.push(`${at}: server name "${name}" is reserved (an object property name)`);
    const server = raw[name];
    if (!isMapping(server)) { errors.push(`${sp}: must be a mapping`); continue; }
    for (const key of Object.keys(server)) {
      if ((REFUSED_MCP_KEYS as readonly string[]).includes(key)) {
        errors.push(`${sp}.${key}: not allowed; a rig spec may declare only a stdio server's command, args, enabled_tools and timeouts`);
      } else if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
        errors.push(`${sp}.${key}: unknown key; allowed: ${ALLOWED_KEYS.join(", ")}`);
      }
    }
    const command = server["command"];
    if (typeof command !== "string" || !command.trim()) errors.push(`${sp}.command: required non-empty string`);
    else if (!cleanText(command)) errors.push(`${sp}.command: must not contain control, format or separator characters`);
    else if (/\s/.test(command)) errors.push(`${sp}.command: ${NO_WHITESPACE}`);
    else if (!nodePath.isAbsolute(command)) errors.push(`${sp}.command: must be an absolute path (got "${command}")`);
    const args = server["args"];
    if (args !== undefined) {
      if (!Array.isArray(args)) errors.push(`${sp}.args: must be a list of strings`);
      else args.forEach((a, i) => {
        if (typeof a !== "string") errors.push(`${sp}.args[${i}]: must be a string`);
        else if (!cleanText(a)) errors.push(`${sp}.args[${i}]: must not contain control, format or separator characters`);
        else if (/\s/.test(a)) errors.push(`${sp}.args[${i}]: ${NO_WHITESPACE}`);
      });
    }
    const tools = server["enabled_tools"];
    if (tools === undefined) errors.push(`${sp}.enabled_tools: required; list the exact tools this seat may call`);
    else if (!Array.isArray(tools) || tools.length === 0) errors.push(`${sp}.enabled_tools: must be a non-empty list of tool names`);
    else tools.forEach((t, i) => {
      if (typeof t !== "string" || !TOOL_NAME.test(t)) errors.push(`${sp}.enabled_tools[${i}]: must be a tool name (letters, digits, '_', '.', '-')`);
    });
    for (const key of ["startup_timeout_sec", "tool_timeout_sec"] as const) {
      const v = server[key];
      if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v) || v < MIN_TIMEOUT_SEC || v > MAX_TIMEOUT_SEC)) {
        errors.push(`${sp}.${key}: must be a number of seconds from ${MIN_TIMEOUT_SEC} to ${MAX_TIMEOUT_SEC}`);
      }
    }
  }
  return errors;
}

/** The typed form of a block that validateMcpServersBlock accepted. */
export function normalizeMcpServers(raw: unknown): CodexMcpServers | undefined {
  if (!isMapping(raw)) return undefined;
  // Null prototype: a key can only ever be an own entry, whatever its name.
  const out = Object.create(null) as CodexMcpServers;
  for (const [name, value] of Object.entries(raw)) {
    const s = value as Record<string, unknown>;
    out[name] = {
      command: s["command"] as string,
      args: Array.isArray(s["args"]) ? [...(s["args"] as string[])] : [],
      enabledTools: [...(s["enabled_tools"] as string[])],
      ...(typeof s["startup_timeout_sec"] === "number" ? { startupTimeoutSec: s["startup_timeout_sec"] } : {}),
      ...(typeof s["tool_timeout_sec"] === "number" ? { toolTimeoutSec: s["tool_timeout_sec"] } : {}),
    };
  }
  return out;
}

/** The spec spelling of a typed declaration (serialization and stored snapshots). */
export function serializeMcpServer(d: CodexMcpServerDeclaration): Record<string, unknown> {
  return {
    command: d.command,
    ...(d.args.length ? { args: [...d.args] } : {}),
    enabled_tools: [...d.enabledTools],
    ...(d.startupTimeoutSec !== undefined ? { startup_timeout_sec: d.startupTimeoutSec } : {}),
    ...(d.toolTimeoutSec !== undefined ? { tool_timeout_sec: d.toolTimeoutSec } : {}),
  };
}

function inside(child: string, parent: string): boolean {
  const rel = nodePath.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !nodePath.isAbsolute(rel));
}

function realOrSelf(p: string): string {
  try { return realpathSync(p); } catch { return nodePath.resolve(p); }
}

/** The file-system reads the trust judgement makes; injectable so a test can present a foreign owner. */
export interface PathJudgeIo {
  lstat(p: string): Stats;
  stat(p: string): Stats;
  realpath(p: string): string;
  uid(): number | undefined;
  /** Directories a sandboxed Codex seat may write (its writable roots besides its cwd). */
  tempRoots(): string[];
}

/** The roots a sandboxed seat may always write, as written (macOS links /tmp and /var into /private). The host's own temp directory is added to these. */
const FIXED_TEMP_ROOTS = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];

/** The fixed roots and the host's temp directory, as written and resolved. Named from the HostEnvironment, never from TMPDIR, TMP or TEMP. */
export function pathJudgeTempRoots(host: Pick<HostEnvironment, "tempDir"> | null): string[] {
  const roots = [...FIXED_TEMP_ROOTS, ...(host ? [host.tempDir()] : [])].filter(Boolean);
  const out = new Set<string>();
  for (const r of roots) {
    out.add(nodePath.resolve(r));
    try { out.add(realpathSync(r)); } catch { /* absent on this host */ }
  }
  return [...out];
}

/** The host the default judgement takes its temp directory from; the composition root installs it once (none installed: the fixed roots only). */
let installedTempHost: Pick<HostEnvironment, "tempDir"> | null = null;
export function installPathJudgeHost(host: Pick<HostEnvironment, "tempDir"> | null): void { installedTempHost = host; }

export const DEFAULT_PATH_JUDGE_IO: PathJudgeIo = {
  lstat: (p) => lstatSync(p),
  stat: (p) => statSync(p),
  realpath: (p) => realpathSync(p),
  uid: () => (typeof process.getuid === "function" ? process.getuid() : undefined),
  tempRoots: () => pathJudgeTempRoots(installedTempHost),
};

/** The same judgement with an explicit host's temp directory (what the composition root passes). */
export function pathJudgeIoOf(host: Pick<HostEnvironment, "tempDir">): PathJudgeIo {
  return { ...DEFAULT_PATH_JUDGE_IO, tempRoots: () => pathJudgeTempRoots(host) };
}

/**
 * Whether a file OpenRig will act on (a server binary, or a spec file named with --spec) could have been
 * written or swapped by someone other than this user, including a sandboxed seat (security review N3, F1,
 * F2; Jim, 2026-10-20). Refused when the path as written or as resolved:
 *  - lies inside the seat's working directory, the spec's directory (binaries only), any git work tree, any
 *    `.workspaces` directory, or a sandbox-writable root (/tmp, $TMPDIR, /var/folders); or
 *  - has a component not owned by this user or root, or a non-link component writable by group or others.
 * Every component of BOTH chains is examined: the written chain with lstat (a link is judged by its owner
 * and by the directory holding it, so a link in a 0777 directory is refused), the resolved chain with stat.
 * There is no sticky-bit exemption: a sandboxed seat can write the sticky temp roots.
 * workspaces-o9o.91: `runningInstall` names the running OpenRig install's daemon folder (the folder holding the dist the
 * daemon runs and its bundled specs). A git work tree or `.workspaces` directory found AT OR ABOVE that folder does not make a
 * path inside it untrusted: whatever could change files there could change the code the daemon runs. The folder is matched
 * by identity (dev:ino, links not followed on the written chain), a tree INSIDE it still counts, and every other rule stays.
 * Returns null when trusted; `missing` when the path does not resolve. An untrusted answer names the rule it broke.
 */
export type UntrustedRule = "location" | "owner" | "mode" | "inspect";

export function untrustedPathProblem(
  file: string,
  what: string,
  roots: { seatCwd?: string | null; specDir?: string | null; runningInstall?: string | null },
  io: PathJudgeIo = DEFAULT_PATH_JUDGE_IO,
): { kind: "missing" } | { kind: "untrusted"; why: string; rule: UntrustedRule } | null {
  const written = nodePath.resolve(file);
  let real: string;
  try { real = io.realpath(file); } catch { return { kind: "missing" }; }
  const located = deniedLocation([written, real], file, what, roots, io);
  if (located) return { kind: "untrusted", why: located, rule: "location" };
  return unprotectedChainProblem(file, what, written, real, io);
}

/**
 * The owner and mode half of untrustedPathProblem, on its own (workspaces-n31: a skill catalog root lives in a git work tree by design,
 * so the location rule does not apply to it, while this half does). Every component of the written chain (lstat) and of the resolved
 * chain (stat), up to `/`, must be owned by this user or root, and no component that is not a link may be writable by group or others.
 * Null when protected (or when the user is unknown, as untrustedPathProblem has always done); otherwise the reason and the rule.
 */
export function unprotectedChainProblem(
  file: string, what: string, written: string, real: string, io: PathJudgeIo,
): { kind: "untrusted"; why: string; rule: UntrustedRule } | null {
  const uid = io.uid();
  if (uid !== undefined) {
    for (const [chain, read] of [[written, (p: string) => io.lstat(p)], [real, (p: string) => io.stat(p)]] as const) {
      let p = chain;
      for (;;) {
        let st: Stats;
        try { st = read(p); } catch { return { kind: "untrusted", why: `${what} ${file}: ${p} cannot be inspected`, rule: "inspect" }; }
        if (st.uid !== uid && st.uid !== 0) return { kind: "untrusted", why: `${what} ${file} is not protected: ${p} is owned by uid ${st.uid}, not by you or root`, rule: "owner" };
        if (!st.isSymbolicLink() && (st.mode & 0o022) !== 0) return { kind: "untrusted", why: `${what} ${file} is not protected: ${p} is writable by group or others`, rule: "mode" };
        const up = nodePath.dirname(p);
        if (up === p) break;
        p = up;
      }
    }
  }
  return null;
}

/**
 * Where a declared server's executable may be: the trust judgement above, plus (with `requireExecutable`, at
 * the switch and every launch) an existing executable regular file. Spec preflight passes
 * `requireExecutable: false` and leaves a missing binary to a warning, since a declared server is off by default.
 */
export function mcpServerPlacementProblem(
  server: Pick<CodexMcpServerDeclaration, "command">,
  roots: { seatCwd?: string | null; specDir?: string | null },
  opts: { requireExecutable: boolean },
  io: PathJudgeIo = DEFAULT_PATH_JUDGE_IO,
): string | null {
  const what = "its command";
  const judged = untrustedPathProblem(server.command, what, roots, io);
  if (judged?.kind === "missing") {
    if (opts.requireExecutable) return `its command ${server.command} does not exist`;
    // Not installed yet: judge the places the path names (by identity of the directories that exist), so a
    // declaration pointing into a seat's folder or a temp root is refused at preflight before the binary exists.
    return deniedLocation([nodePath.resolve(server.command)], server.command, what, roots, io);
  }
  if (judged) return judged.why;
  if (opts.requireExecutable) {
    try {
      const real = io.realpath(server.command);
      if (!io.stat(real).isFile()) return `its command ${server.command} is not a regular file`;
      accessSync(real, constants.X_OK);
    } catch {
      return `its command ${server.command} is not executable`;
    }
  }
  return null;
}

/**
 * Location checks compared by IDENTITY, not text (security re-check of 53a39e80, R2). macOS volumes are
 * case-insensitive and reachable through firmlinks (/System/Volumes/Data/...), so the same directory has many
 * spellings and a seat chooses the spelling it sends. Every existing ancestor of each candidate path is
 * stat'ed, and a named root (the seat's cwd, the spec directory, each temp root) matches when its own
 * dev/ino is among them. `.workspaces` is matched case-insensitively and `.git` by existence, both of which
 * hold under any spelling of the ancestors.
 */
function deniedLocation(paths: string[], file: string, what: string, roots: { seatCwd?: string | null; specDir?: string | null; runningInstall?: string | null }, io: PathJudgeIo): string | null {
  const ids = new Set<string>();
  for (const p of paths) for (const id of ancestorIdentities(p, io)) ids.add(id);
  const chooses = what === "its command" ? "the program" : "what runs";
  const named: Array<[string, string | null | undefined]> = [["the seat's working directory", roots.seatCwd], ["the rig spec's directory", roots.specDir]];
  for (const [label, root] of named) {
    if (!root) continue;
    const id = identityOf(root, io);
    if (id && ids.has(id)) return `${what} ${file} lies inside ${label} (${root}), so content there could choose ${chooses}`;
  }
  for (const temp of io.tempRoots()) {
    const id = identityOf(temp, io);
    if (id && ids.has(id)) return `${what} ${file} lies inside the temporary directory ${temp}, which a sandboxed seat can write`;
  }
  const installId = roots.runningInstall ? identityOf(roots.runningInstall, io) : null;
  for (const p of paths) {
    // The waiver holds only on a chain with no link in it (verify-sec, o9o.91). lstat follows every component but the last, so
    // a link anywhere in a typed path (a checkout's link to the install's package folder, say) would reach the install's own
    // dev:ino and stop the walk early. A path whose resolved form differs from itself contains a link, and is judged unwaived.
    const linkFree = (() => { try { return io.realpath(p) === nodePath.resolve(p); } catch { return false; } })();
    const tree = controlledTree(p, linkFree ? installId : null, io);
    if (tree) return `${what} ${file} lies inside ${tree}, so content there could choose ${chooses}`;
  }
  return null;
}

/** "dev:ino" of the entry itself (a link is not followed); null when it cannot be lstat'ed. */
function unfollowedIdentityOf(p: string, io: PathJudgeIo): string | null {
  try { const st = io.lstat(p); return `${st.dev}:${st.ino}`; } catch { return null; }
}

/** "dev:ino" of a path (links followed); null when it cannot be stat'ed. */
export function identityOf(p: string, io: PathJudgeIo = DEFAULT_PATH_JUDGE_IO): string | null {
  try { const st = io.stat(p); return `${st.dev}:${st.ino}`; } catch { return null; }
}

/** The identities of a path and every ancestor that exists (a missing tail is skipped, so a not-yet-installed
 *  binary is still judged by the directories it names). */
function ancestorIdentities(p: string, io: PathJudgeIo): string[] {
  const out: string[] = [];
  let d = nodePath.resolve(p);
  for (;;) {
    const id = identityOf(d, io);
    if (id) out.push(id);
    const up = nodePath.dirname(d);
    if (up === d) return out;
    d = up;
  }
}

/** The nearest enclosing git work tree or `.workspaces` directory (any letter case) of a path; null when none. The walk stops at
 *  the running install's daemon folder (`installId`, its dev:ino): what encloses the install does not count (o9o.91). The caller
 *  passes `installId` only for a path with no link in it, since lstat would follow a link in an earlier component. */
function controlledTree(p: string, installId: string | null = null, io: PathJudgeIo = DEFAULT_PATH_JUDGE_IO): string | null {
  let d = nodePath.dirname(p);
  for (;;) {
    if (installId !== null && unfollowedIdentityOf(d, io) === installId) return null;
    if (nodePath.basename(d).toLowerCase() === ".workspaces") return `the seat workspaces directory ${d}`;
    if (existsSync(nodePath.join(d, ".git"))) return `the git work tree ${d}`;
    const up = nodePath.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/**
 * Whether a spec file named with `rig seat set-mcp --spec` may supply a declaration (Jim, 2026-10-20,
 * "Allow-list", after the re-check of 53a39e80). Accepted only when ALL hold:
 *  - its resolved file lies under one of the trusted spec roots (the release copies under ~/.agents-release,
 *    the spec library, the rig's recorded spec directory), compared by dev/ino of the resolved chain, so no
 *    spelling of a path (case, firmlink, link) changes the answer and no seat-writable root that nobody
 *    listed (an --add-dir state folder, a configured writable_root) can qualify;
 *  - it is a regular file with exactly one link (a hard link elsewhere could be written through);
 *  - the deny rules and the ownership rule of untrustedPathProblem pass for it as well.
 */
export function specFileTrustProblem(
  file: string,
  trustedRoots: string[],
  seatCwd: string | null,
  io: PathJudgeIo = DEFAULT_PATH_JUDGE_IO,
  opts: { runningInstall?: string | null } = {},
): string | null {
  let real: string;
  let st: Stats;
  try { real = io.realpath(file); st = io.stat(real); } catch { return null; } // unreadable: the caller's read reports it
  if (!st.isFile()) return `the spec file ${file} is not a regular file`;
  if (st.nlink > 1) return `the spec file ${file} has ${st.nlink} hard links; a link elsewhere could change it`;
  const chain = new Set(ancestorIdentities(real, io));
  const anchored = trustedRoots.some((root) => { const id = identityOf(root, io); return id !== null && chain.has(id); });
  if (!anchored) {
    // OF-49: a spec in ANOTHER OpenRig install's bundled specs is not "outside every root" by accident: only the running
    // install's bundled specs are trusted, so say that instead of the general message.
    const other = otherInstallSpecsRoot(real) ?? otherInstallSpecsRoot(nodePath.resolve(file));
    if (other) return `the spec file ${file} lies in the bundled specs of another OpenRig install (${other}); only the running install's bundled specs (${runningShippedSpecsRoot()}) and the other trusted spec roots (${trustedRoots.join(", ") || "none configured"}) are trusted`;
    return `the spec file ${file} is not under a trusted spec root (${trustedRoots.join(", ") || "none configured"})`;
  }
  const judged = untrustedPathProblem(file, "the spec file", { seatCwd, runningInstall: opts.runningInstall ?? null }, io);
  return judged?.kind === "untrusted" ? judged.why : null;
}

/** The trusted spec roots for --spec: the released spec copies and the spec library roots. The rig's recorded
 *  spec directory is added per request by the caller. */
export function mcpSpecRoots(input: { home: string; specLibraryRoots: string[] }): string[] {
  return [nodePath.join(input.home, ".agents-release"), ...input.specLibraryRoots];
}

/** One switched-on server for one seat: the declaration snapshot and the spec directory it came from. */
export interface SeatMcpServer {
  name: string;
  declaration: CodexMcpServerDeclaration;
  /** Directory of the spec file the declaration was read from; the command may not lie inside it. */
  specDir: string | null;
  /** sha256 of the binary the command resolved to when the server was switched on (Jim, 2026-10-20). */
  commandSha256: string;
  /** The config files named in the declaration's args, pinned at switch-on (OF-50). Always present on an entry
   *  written by a current switch-on (possibly empty); an entry without it is refused. */
  argFiles: McpArgFilePin[];
}

/** One file argument pinned at switch-on: the arg's value as written, the real path it resolved to, and its sha256. */
export interface McpArgFilePin {
  arg: string;
  realPath: string;
  sha256: string;
}

/** Flags whose next argument is a config file the server reads (mcpls: `-c, --config <FILE>`). A value MUST be
 *  an absolute path to an existing regular file, else it cannot be pinned. The short flag `-c` also takes its
 *  value attached (`-c=<path>`, `-c<path>`), as clap-style short options do; `--flag=value` works for the long ones.
 *
 *  RESIDUAL (security review N2): a declaration with NO config flag at all pins no config. mcpls then falls back
 *  to $MCPLS_CONFIG and the user's config directory, which the declaration cannot name (env is refused in a
 *  spec), and OpenRig does not build environment pinning for it. */
export const MCP_CONFIG_FLAGS: readonly string[] = ["--config", "--config-file", "-c"];

/**
 * The file arguments of a declaration, pinned (OF-50). The rule:
 *   1. the value after a known config flag (MCP_CONFIG_FLAGS), or after `=` in `--flag=value`, must be an
 *      absolute path to an existing regular file (after links), otherwise the declaration cannot be pinned
 *      and is refused;
 *   2. any other arg (or `--flag=value` value) that is an absolute path to an existing regular file (after
 *      links) is pinned too;
 *   3. every pinned file must pass the binary's placement and ownership rule (not in the seat's folder, a git
 *      tree, `.workspaces` or a temp root; no foreign owner or group/other-writable component), because a
 *      config names what the server spawns and a pin of planted bytes would bless them.
 * Each pin records the real path (so a retargeted link is a change) and the sha256 of the bytes behind it.
 * Directories, devices and relative or missing paths in rule 2 are not files and are not pinned; a path that
 * becomes a regular file later is caught at launch because the same rule is re-run and compared.
 */
export function mcpArgFilePins(
  args: string[],
  /** Where a pinned file may lie: judged with the binary's rule (untrustedPathProblem), minus the spec directory
   *  (a config legitimately sits beside the spec in a release). Omitted: no placement judgement (unit use only). */
  place?: { seatCwd: string | null; io?: PathJudgeIo },
): { ok: true; pins: McpArgFilePin[] } | { ok: false; error: string } {
  const pins: McpArgFilePin[] = [];
  const io = place?.io ?? DEFAULT_PATH_JUDGE_IO;
  // A hard link elsewhere could change a pinned file's bytes after the pin, unless nobody but root can write
  // either name: root-owned, not group/other-writable, in a chain of root-owned, not group/other-writable
  // directories (a system binary such as /usr/bin/<tool> with many links stays allowed).
  const rootControlled = (real: string): boolean => {
    try {
      const sealed = (st: Stats) => st.uid === 0 && (st.mode & 0o022) === 0;
      if (!sealed(io.stat(real))) return false;
      for (let dir = nodePath.dirname(real); ; dir = nodePath.dirname(dir)) {
        if (!sealed(io.stat(dir))) return false;
        if (nodePath.dirname(dir) === dir) return true;
      }
    } catch { return false; }
  };
  const regularFile = (value: string): { realPath: string; sha256: string } | "unreadable" | { linked: number } | null => {
    if (!nodePath.isAbsolute(value)) return null;
    let real: string;
    try {
      real = realpathSync(value);
      const st = statSync(real);
      if (!st.isFile()) return null;
      if (st.nlink > 1 && !rootControlled(real)) return { linked: st.nlink };
    } catch { return null; }
    try { return { realPath: real, sha256: createHash("sha256").update(readFileSync(real)).digest("hex") }; } catch { return "unreadable"; }
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const eq = /^(--[^=]+)=(.*)$/s.exec(arg);
    const short = /^-c(=?)(.+)$/s.exec(arg); // -c=<v> and -c<v>; "-c" alone is the flag
    const value = eq ? eq[2]! : short ? short[2]! : arg;
    const afterFlag = i > 0 && MCP_CONFIG_FLAGS.includes(args[i - 1]!);
    const mustBeFile = afterFlag || short !== null || (eq !== null && MCP_CONFIG_FLAGS.includes(eq[1]!));
    const hit = regularFile(value);
    if (hit === "unreadable") return { ok: false, error: `the file argument ${value} cannot be read to pin its checksum` };
    if (hit && "linked" in hit) return { ok: false, error: `the file argument ${value} has ${hit.linked} hard links; a link elsewhere could change it after it is pinned` };
    if (!hit) {
      if (mustBeFile) return { ok: false, error: `the config file argument ${value} is not an absolute path to an existing regular file, so it cannot be pinned` };
      continue;
    }
    if (place) {
      const judged = untrustedPathProblem(value, "the config file", { seatCwd: place.seatCwd }, place.io);
      if (judged?.kind === "untrusted") return { ok: false, error: judged.why };
    }
    pins.push({ arg, realPath: hit.realPath, sha256: hit.sha256 });
  }
  const last = args[args.length - 1];
  if (last !== undefined && MCP_CONFIG_FLAGS.includes(last)) {
    return { ok: false, error: `the config flag ${last} has no value, so nothing can be pinned` };
  }
  return { ok: true, pins };
}

/** What differs between the pins recorded at switch-on and the files now; null when identical. */
export function mcpArgFileProblem(args: string[], pinned: McpArgFilePin[], place?: { seatCwd: string | null; io?: PathJudgeIo }): string | null {
  const now = mcpArgFilePins(args, place);
  if (!now.ok) return now.error;
  const key = (list: McpArgFilePin[]) => JSON.stringify(list.map((p) => [p.arg, p.realPath]));
  if (key(now.pins) !== key(pinned)) {
    const show = (list: McpArgFilePin[]) => list.map((p) => `${p.arg} -> ${p.realPath}`).join(", ") || "none";
    return `the files its arguments name now resolve differently (switched on: ${show(pinned)}; now: ${show(now.pins)})`;
  }
  for (let i = 0; i < pinned.length; i++) {
    if (now.pins[i]!.sha256 !== pinned[i]!.sha256) {
      return `the file ${pinned[i]!.arg} (${pinned[i]!.realPath}) now has sha256 ${now.pins[i]!.sha256}, not the ${pinned[i]!.sha256} switched on`;
    }
  }
  return null;
}

/** sha256 (hex) of the file a command resolves to now; null when it cannot be read. */
export function commandBinarySha256(command: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(realpathSync(command))).digest("hex");
  } catch {
    return null;
  }
}

/** What a launch path is told about a seat: its switched-on servers, or why they cannot be read. */
export type SeatMcpSelection = { ok: true; servers: SeatMcpServer[] } | { ok: false; error: string };

/** TOML basic string. Validation already refused control characters and lone surrogates, and for every
 *  other character JSON's escapes (\" and \\) are TOML's escapes too. */
const tomlString = (value: string) => JSON.stringify(value);

/** The single `-c mcp_servers.<name>={...}` inline-table override for one server (no leading space). */
export function renderCodexMcpOverride(server: SeatMcpServer): string {
  const d = server.declaration;
  const parts = [`command=${tomlString(d.command)}`, `args=[${d.args.map(tomlString).join(",")}]`];
  if (d.startupTimeoutSec !== undefined) parts.push(`startup_timeout_sec=${d.startupTimeoutSec}`);
  if (d.toolTimeoutSec !== undefined) parts.push(`tool_timeout_sec=${d.toolTimeoutSec}`);
  parts.push(`enabled_tools=[${d.enabledTools.map(tomlString).join(",")}]`);
  return `mcp_servers.${server.name}={${parts.join(",")}}`;
}

/**
 * The launch segment for a seat's switched-on servers: one ` -c '<override>'` per server, in name
 * order, quoted with the fork's shellQuote. Every server is re-validated (shape, then place, with an
 * existing executable required) before anything is rendered, so a malformed or misplaced declaration
 * refuses the launch with the remedy instead of reaching Codex. No selection, or none switched on,
 * renders "" and the command is byte-identical to a launch without this feature.
 */
export function prepareSeatMcpLaunchArgs(
  selection: SeatMcpSelection | undefined,
  seatCwd: string,
  quote: (value: string) => string,
  /** The sandbox this launch actually passes (observed from its posture flags); null when a profile decides. */
  sandbox: string | null,
  /** Server names other Codex config layers already define; asked only when a server is switched on. */
  existingNames?: () => ReturnType<typeof codexConfigServerNames>,
  /** The trust rule's file-system reads; production never passes it (tests anchor fixtures with it). */
  io: PathJudgeIo = DEFAULT_PATH_JUDGE_IO,
): { ok: true; arg: string; warnings: string[] } | { ok: false; error: string } {
  if (!selection) return { ok: true, arg: "", warnings: [] };
  if (!selection.ok) return { ok: false, error: `Codex MCP servers for this seat cannot be read: ${selection.error}` };
  const servers = [...selection.servers].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  let arg = "";
  const warnings: string[] = [];
  const taken = servers.length && existingNames ? existingNames() : { ok: true as const, names: new Map<string, string>() };
  if (!taken.ok) return { ok: false, error: `Codex MCP servers for this seat cannot start: ${taken.error}` };
  for (const server of servers) {
    const remedy = `turn it off with: rig seat set-mcp <seat> ${server.name} off`;
    const shape = validateMcpServersBlock({ [server.name]: serializeMcpServer(server.declaration) }, "codex", "seat");
    if (shape.length) return { ok: false, error: `Codex MCP server "${server.name}" for this seat is not valid (${shape.join("; ")}); ${remedy}` };
    const definedIn = taken.names.get(server.name);
    if (definedIn) {
      return { ok: false, error: `Codex MCP server "${server.name}" for this seat cannot start: a server named "${server.name}" is already defined in ${definedIn}, and Codex would merge that definition (its env, cwd or transport) into this one; remove or rename it there, or ${remedy}` };
    }
    const again = `switch it on again to accept the new binary (${setOff(`rig seat set-mcp <seat> ${shellWord(server.name)} on --reason ...`)}), or ${remedy}`;
    const place = mcpServerPlacementProblem(server.declaration, { seatCwd, specDir: server.specDir }, { requireExecutable: true }, io);
    if (place) {
      return { ok: false, error: `Codex MCP server "${server.name}" for this seat cannot start: ${place}; ${/does not exist$/.test(place) ? again : remedy}` };
    }
    // The binary pinned at switch-on, recomputed at every launch: an upgrade, an edit or a retargeted link
    // is refused until an operator switches the server on again.
    const now = commandBinarySha256(server.declaration.command);
    if (now !== server.commandSha256) {
      return { ok: false, error: `Codex MCP server "${server.name}" for this seat cannot start: its command ${server.declaration.command} now resolves to a binary whose sha256 (${now ?? "unreadable"}) differs from the one switched on (${server.commandSha256}); ${again}` };
    }
    // The config files its args name, pinned the same way (OF-50): content, real path (a retargeted link) and
    // the set of files must all be as switched on.
    const fileProblem = mcpArgFileProblem(server.declaration.args, server.argFiles, { seatCwd, io });
    if (fileProblem) {
      return { ok: false, error: `Codex MCP server "${server.name}" for this seat cannot start: ${fileProblem}; if the change is intended, check the config file and switch it on again (${setOff(`rig seat set-mcp <seat> ${shellWord(server.name)} on --reason ...`)}), or ${remedy}` };
    }
    arg += ` -c ${quote(renderCodexMcpOverride(server))}`;
    // Measured (design report M9, review N1): Codex does not sandbox MCP server processes. Jim's rule:
    // allow on a seat that is not full_bypass, and say so at every launch.
    if (sandbox !== "danger-full-access") warnings.push(unsandboxedServerWarning(server.name, `this launch's sandbox is ${sandbox ?? "decided by a Codex profile"}, not danger-full-access`));
  }
  return { ok: true, arg, warnings };
}

/** The warning for a server that will run with the user's full rights on a seat whose own commands are sandboxed. */
export function unsandboxedServerWarning(name: string, why: string): string {
  return `Codex MCP server "${name}" runs outside Codex's sandbox with your full user rights (${why}); it can do what this seat's own commands cannot.`;
}

/** The Codex config files whose `mcp_servers` tables a `-c mcp_servers.<name>` override would merge with:
 *  the shared config.toml, a selected profile file, and every `.codex/config.toml` from the seat's working
 *  directory up to the root (Codex reads a trusted project's; checking all of them is the stricter reading). */
export function codexConfigLayerFiles(input: { sharedCodexHome: string; seatCwd: string; profileFile?: string | null }): string[] {
  const files = [nodePath.join(input.sharedCodexHome, "config.toml")];
  if (input.profileFile) files.push(input.profileFile);
  let d = nodePath.resolve(input.seatCwd);
  for (;;) {
    files.push(nodePath.join(d, ".codex", "config.toml"));
    const up = nodePath.dirname(d);
    if (up === d) break;
    d = up;
  }
  return files;
}

/** Server NAMES already defined in those files (name -> first file defining it). Each existing file is
 *  parsed and only the keys of its `mcp_servers` table are kept; no value is returned, logged or stored. A
 *  file that exists but cannot be read or parsed is an error: a same-named server cannot be ruled out. */
export function codexConfigServerNames(files: string[]): { ok: true; names: Map<string, string> } | { ok: false; error: string } {
  const names = new Map<string, string>();
  for (const file of files) {
    if (!existsSync(file)) continue;
    let table: unknown;
    try {
      table = (parseToml(readFileSync(file, "utf-8")) as Record<string, unknown>)["mcp_servers"];
    } catch (err) {
      return { ok: false, error: `${file} cannot be read to rule out a same-named server (${(err as Error).message.split("\n")[0]})` };
    }
    if (table && typeof table === "object" && !Array.isArray(table)) {
      for (const name of Object.keys(table)) if (!names.has(name)) names.set(name, file);
    }
  }
  return { ok: true, names };
}
