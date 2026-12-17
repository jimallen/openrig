import { resolveSharedCodexHome } from "../../shared-codex-home.js";
import { createHash } from "node:crypto";
import type { HostEnvironment } from "../../host-environment.js";
import * as path from "node:path";
import { parse as parseToml } from "smol-toml";
import { unrestrictedCodexConfigWrites, type CodexConfigWritePolicy } from "./codex-config-write-policy.js";
import { CODEX_CONFIG_POLICY, CODEX_PROFILE_POLICY, CredentialFileRefusedError, SEAT_CREDENTIAL_LINKS, rewriteGuardedFileWith, seatCredentialLinkPolicy, writeReplacingWith, type CredentialFileReader, type GuardedFileOps, type SeatCredentialLink } from "../../credential-file.js";
import { codexActivityHookTrustRecords, computeCodexHandlerHash, findTomlTable, lineStartsAtDocumentLevel, upsertCodexHookTrust, upsertVerifiedCodexHookTrust } from "./codex-hook-trust.js";
import type { SessionName } from "../../session-name.js";
import type { Clock } from "../../time-values.js";
import { CODEX_SEATS_FOLDER } from "../../instance-credential-paths.js";

/** Claiming a new name for a file, never replacing anything there: claimed; taken (something is already at the name); or missing (the
 *  file, or the folder the name goes in, is not there). */
export type NameClaim = { kind: "claimed" } | { kind: "taken" } | { kind: "missing" };
/** Removing a name: removed, or absent (nothing was there to remove). */
export type NameRemoval = { kind: "removed" } | { kind: "absent" };
/** Making one folder, never recursively: made; exists (a directory — or a link to one — is already at the name);
 *  not_a_directory (something else is already at the name, such as a regular file, a link to a file, or a dangling link),
 *  with the platform's message; or parent_missing, with the platform's message for when the parent is still missing after it was made. */
export type FolderMaking =
  | { kind: "made" }
  | { kind: "exists" }
  | { kind: "not_a_directory"; message: string }
  | { kind: "parent_missing"; message: string };

/** The seat home's file port. The answers above are the only failures it reports in the domain's words; any other failure is thrown
 *  as the platform raised it, which refuses the launch with the platform's own message (o5hv). */
export interface CodexSeatHomeFs {
  readonly guardedFiles: GuardedFileOps;
  readlink(path: string): Promise<string>;
  symlink(target: string, path: string): Promise<void>;
  /** A hard link to `existingPath` at the new name. */
  claimHardLink(existingPath: string, newPath: string): Promise<NameClaim>;
  /** A symbolic link to `target` at the new name. */
  claimSymlink(target: string, path: string): Promise<NameClaim>;
  removeName(path: string): Promise<NameRemoval>;
  makeFolder(path: string, mode: number): Promise<FolderMaking>;
  lstat(path: string): Promise<{ isSymbolicLink(): boolean; isFile(): boolean; isDirectory(): boolean }>;
  realpath(path: string): Promise<string>;
  mkdir(path: string, opts?: { recursive?: boolean; mode?: number }): Promise<unknown>;
  copyFile(src: string, dest: string): Promise<void>;
  readdir(path: string): Promise<string[]>;
}

/**
 * OPR-fork: codex seats must NOT share one ~/.codex app-server environment.
 *
 * Codex's managed app-server is a singleton PER CODEX_HOME: the first TUI in a
 * home spawns it, and its environment (including our OPENRIG_* seat-identity
 * stamps) freezes with that first launcher. Every later codex TUI in the same
 * home runs its agent shell tools with the FIRST seat's env — so
 * `rig whoami` / `rig send` inside a codex seat resolve identity env-first
 * (whoami steps 3/4) to a foreign seat (measured live: a verify seat resolved
 * as queue-worker@kernel via resolvedBy=node_id on codex 0.158.0).
 *
 * Fix: each codex seat launches with CODEX_HOME set to a per-seat home. The
 * codex harness and its managed app-server then freeze the RIGHT seat's env.
 * The seat home shares the operator's account material by symlink (auth,
 * config incl. project trust state, packages, skills) and COPIES profile
 * fragments: a copied <profile>.config.toml canonicalizes to a per-seat path,
 * keeping codex resume key_source distinct per seat instead of collapsing all
 * seats onto the shared profile path.
 */

const SYMLINKED_ENTRIES = [
  "auth.json",
  "config.toml",
  "AGENTS.md",
  "plugins",
  "rules",
  "skills",
  "shell_snapshots",
  "mcp-oauth-locks",
] as const;

// `packages` is deliberately NOT symlinked wholesale: codex's app-server
// management mutates `packages/app-server-daemon/current` (absolute link). If
// every seat home shared the packages dir, each daemon install would repoint
// the link INTO the last-installed seat's home — observed live: a test-run
// seat home was later deleted and the shared current dangled, breaking daemon
// startup for every other seat. Instead each seat gets a REAL packages dir:
// releases are symlinked (the heavy payload, immutable), and `current` is an
// absolute link rooted INSIDE the seat home (through the releases symlink).

export interface CodexSeatHome {
  /** The per-seat CODEX_HOME directory (…/codex-seats/<sanitized session>). */
  path: string;
  linked: string[];
  copiedProfiles: string[];
  /** Profile fragments NOT used because they carry an OpenRig seat identity variable (OF-43): a shared source
   *  is not copied; a seat-home copy is moved aside as `<name>.refused-openrig-identity`. */
  refusedProfiles: string[];
  /** What an operator should be told about this launch's profiles, one sentence each, names only (OF-115): a profile
   *  moved aside or not copied, and a shared config.toml that sets an identity variable for every seat. The launchers
   *  put these in the launch's warnings; the same text is also logged. */
  warnings: string[];
  /** Hooks declared in the symlinked shared config.toml that still have no current-hash trust record for this seat
   *  after mirroring (workspaces-vax30). Empty when the seat owns its own config.toml; when the write policy forbids
   *  mirroring into a host-wide config (OF-183), only genuinely untrusted hooks (missing/stale/unmodelled) are reported
   *  via a read-only audit while `mirror_write_rejected` is excluded. */
  untrustedHooks: CodexUntrustedHook[];
}

/** The per-seat identity variables the launcher injects (node-launcher.ts). A profile that sets one of these
 *  would give the seat another seat's identity the moment its posture loads it. */
export const CODEX_PROFILE_FOREIGN_IDENTITY_VARS: readonly string[] = [
  "OPENRIG_NODE_ID", "OPENRIG_SESSION_NAME", "OPENRIG_RUNTIME", "OPENRIG_OCCUPANT_GENERATION",
  // workspaces-8en0: a profile that sets it would give the seat another seat's launch credential.
  "OPENRIG_SEAT_CREDENTIAL",
  // The legacy aliases the cli, hooks and daemon read when the OPENRIG_ name is empty (a profile can drop the
  // OPENRIG_ names with shell_environment_policy and set only these). Census: a search for RIGGED_<name> over
  // packages (non-test) finds a read for each of these five and for no other identity variable.
  "RIGGED_NODE_ID", "RIGGED_SESSION_NAME", "RIGGED_RUNTIME", "RIGGED_OCCUPANT_GENERATION",
];

/** The identity variable names a profile's text sets, as keys anywhere in the document or as `NAME=value`
 *  strings; unparseable TOML falls back to a word match (fail closed). Names only, never values. */
export function codexProfileIdentityVars(text: string): string[] {
  const names = CODEX_PROFILE_FOREIGN_IDENTITY_VARS;
  const found: Set<string> = new Set();
  try {
    const walk = (node: unknown): void => {
      if (typeof node === "string") {
        // NAME=value anywhere in the string: after `export `, `&&`, `;` or a space, not only at the start.
        for (const n of names) if (new RegExp(`(?:^|[^A-Za-z0-9_])${n}=`).test(node)) found.add(n);
      } else if (Array.isArray(node)) {
        node.forEach(walk);
      } else if (node && typeof node === "object") {
        for (const [k, v] of Object.entries(node)) {
          if (names.includes(k)) found.add(k);
          walk(v);
        }
      }
    };
    walk(parseToml(text));
  } catch {
    for (const n of names) if (new RegExp(`\\b${n}\\b`).test(text)) found.add(n);
  }
  return [...found].sort();
}

/** Move a refused seat copy (a file, or a symlink to one) to `<dest>.refused-openrig-identity-<ms>-<n>` without ever
 *  replacing a file: the name is claimed first (a hard link for a file, a new link to the same target for a symlink;
 *  a taken name tries the next), then the original name is removed. Returns the new name, or null when the copy was
 *  already gone (missing): a concurrent launch of the same seat moved it first, which is the outcome wanted,
 *  not a failure (OF-115: it used to throw, and the launcher then fell back to the shared CODEX_HOME). */
async function moveAsideUnique(seatFs: CodexSeatHomeFs, dest: string, symlink: boolean, clock: Clock): Promise<string | null> {
  const stamp = Date.parse(clock.now());
  const linkTarget = symlink ? await seatFs.readlink(dest).catch(() => null) : null;
  if (symlink && linkTarget === null) return null;
  for (let n = 0; ; n++) {
    const target = `${dest}.refused-openrig-identity-${String(stamp)}-${String(n)}`;
    const claim = linkTarget !== null ? await seatFs.claimSymlink(linkTarget, target) : await seatFs.claimHardLink(dest, target);
    if (claim.kind === "taken") continue;
    if (claim.kind === "missing") return null;
    await seatFs.removeName(dest); // absent: the other launch removed it first, which is the outcome wanted
    return target;
  }
}

/**
 * Seat-home directory length budget. Codex's managed app-server binds a unix
 * socket UNDER the home dir; macOS sun_path (~104 bytes) is breached by long
 * instance rig names (measured: verify-qa@jims-team-rfp-rulz died with
 * 'shorter than SUN_LEN' under /Users/<u>/.openrig/codex-seats/). Long names
 * fall back to a bounded readable+hashed form: the member stays legible, the
 * hash keeps per-instance distinctness.
 */
const MAX_SESSION_DIR_CHARS = 24;

export function sanitizeSessionForPath(sessionName: string): string {
  // tmux session names are already constrained (letters/digits/._-);
  // keep `@` for readability (exec-cos@jims-team), defend the rest.
  const safe = sessionName.replace(/[^A-Za-z0-9._@-]+/g, "_");
  if (safe.length <= MAX_SESSION_DIR_CHARS) return safe;
  const at = safe.indexOf("@");
  const member = at > 0 ? safe.slice(0, at) : safe.slice(0, 12);
  const rig = at > 0 ? safe.slice(at + 1) : undefined;
  const hash = createHash("sha256").update(sessionName).digest("hex").slice(0, 8);
  if (!rig) return `${member}-${hash}`;
  const rigBudget = Math.max(4, MAX_SESSION_DIR_CHARS - member.length - 10); // '@' + '-' + 8-char hash
  return `${member}@${rig.slice(0, rigBudget)}-${hash}`;
}

export function codexSeatHomePath(openrigHome: string, sessionName: string): string {
  return path.join(openrigHome, CODEX_SEATS_FOLDER, sanitizeSessionForPath(sessionName));
}

/** The per-seat app-server socket shared by the launch and delivery adapters. */
export function codexSeatSocketPath(openrigHome: string, sessionName: string): string {
  return path.join(codexSeatHomePath(openrigHome, sessionName), "run", "app.sock");
}

/**
 * Codex keys hook trust by the config path it loaded, so a seat reading the shared
 * config.toml through its own CODEX_HOME symlink is a different trust key from the
 * shared path (measured: Codex 0.162.1 writes seat-path keys).
 *
 * OF-42: trust moves from the shared key to the seat key only when it can be VERIFIED.
 * The hash Codex stores covers the event and the hook definition (never the path), so
 * OpenRig recomputes it from the file's current hooks and compares:
 *
 * - A `[hooks.state."<shared>:<suffix>"]` record is copied to `<seat>:<suffix>` only when its
 *   stored hash equals the hash Codex computes now for the hook at that position. A stale
 *   record (the hook was edited since it was trusted), a record whose position holds no
 *   hook, and a hook with no record are all left alone: nothing is ever created that the
 *   shared key does not hold, and nothing unverifiable is copied.
 * - A seat record that already equals the current hash is left alone. A seat record whose
 *   hash differs from the current one is stale by the same rule and is replaced, but only
 *   from a verified shared record. A seat record the shared key cannot vouch against is
 *   never touched, so trust given inside the seat for a newer definition survives.
 * - OpenRig's own managed hooks are computed for the seat key directly, so they follow a
 *   relay change after an upgrade.
 */
export interface CodexHookTrustCopy {
  key: string;
  hash: string;
  action: "copied" | "replaced";
}

export type CodexUntrustedHookReason =
  | "missing_canonical_trust"
  | "stale_canonical_trust"
  | "unmodelled_hook_field"
  | "mirror_write_rejected";

export interface CodexUntrustedHook {
  /** TOML event name as authored in `[[hooks.<event>]]` (e.g. `PreToolUse`). */
  readonly event: string;
  /** Codex snake_case event label used in `[hooks.state]` keys (e.g. `pre_tool_use`). */
  readonly eventLabel: string;
  /** Positional `[[hooks.<event>]]` group index. */
  readonly groupIndex: number;
  /** Positional `[[hooks.<event>.hooks]]` handler index within the group. */
  readonly handlerIndex: number;
  /** Codex hook suffix `<event_label>:<group>:<handler>` (e.g. `pre_tool_use:0:0`). */
  readonly suffix: string;
  /** Command string as authored, or null for a non-command / command-less handler. */
  readonly command: string | null;
  /** Why this hook remains untrusted for the seat after mirroring. */
  readonly reason: CodexUntrustedHookReason;
  /** The real shared config.toml path where canonical trust lives (and where the hook is defined). */
  readonly sharedConfigPath: string;
}

const UNTRUSTED_HOOK_REASON_TEXT: Readonly<Record<CodexUntrustedHookReason, string>> = {
  missing_canonical_trust: "no canonical [hooks.state] trust entry under the shared config",
  stale_canonical_trust: "canonical [hooks.state] trust hash is stale (hook changed since it was trusted)",
  unmodelled_hook_field: "hook uses a field or type OpenRig cannot verify against Codex's trust hash",
  mirror_write_rejected: "canonical trust exists, but the seat trust record could not be mirrored into the shared config",
};

/**
 * Pure audit of every `[[hooks.<event>]]` handler in `content` against the PARSED `[hooks.state]`
 * table for `seatKeySource` (workspaces-vax30). Any hook whose current hash is not present under
 * `seatKeySource` — or whose hash cannot be computed (unmodelled field) — is returned with its
 * exact position, command and reason. Trust on another seat's key is never consulted or widened.
 */
export function findUntrustedCodexHooks(
  content: string,
  sharedKeySource: string,
  seatKeySource: string,
): CodexUntrustedHook[] {
  if (sharedKeySource === seatKeySource) return [];
  let hooks: unknown;
  try {
    hooks = (parseToml(content) as Record<string, unknown>)["hooks"];
  } catch {
    return [];
  }
  if (!hooks || typeof hooks !== "object") return [];
  const records = hookStateRecords(content);
  const untrusted: CodexUntrustedHook[] = [];
  for (const [event, groups] of Object.entries(hooks as Record<string, unknown>)) {
    if (event === "state" || !Array.isArray(groups)) continue;
    const eventLabel = codexEventLabel(event);
    groups.forEach((group, groupIndex) => {
      if (!group || typeof group !== "object") return;
      const g = group as Record<string, unknown>;
      if (!Array.isArray(g["hooks"])) return;
      g["hooks"].forEach((handler, handlerIndex) => {
        if (!handler || typeof handler !== "object") return;
        const h = handler as Record<string, unknown>;
        const suffix = `${eventLabel}:${String(groupIndex)}:${String(handlerIndex)}`;
        const command = typeof h["command"] === "string" ? h["command"] : null;
        const wantHash = computeCodexHandlerHash(eventLabel, { matcher: g["matcher"], handler: h, groupFields: g });
        if (wantHash === null) {
          untrusted.push({
            event,
            eventLabel,
            groupIndex,
            handlerIndex,
            suffix,
            command,
            reason: "unmodelled_hook_field",
            sharedConfigPath: sharedKeySource,
          });
          return;
        }
        const seatRecord = records.get(`${seatKeySource}:${suffix}`);
        if (seatRecord?.trusted_hash === wantHash) return;
        const sharedRecord = records.get(`${sharedKeySource}:${suffix}`);
        const reason: CodexUntrustedHookReason =
          sharedRecord?.trusted_hash === wantHash
            ? "mirror_write_rejected"
            : typeof sharedRecord?.trusted_hash === "string"
              ? "stale_canonical_trust"
              : "missing_canonical_trust";
        untrusted.push({
          event,
          eventLabel,
          groupIndex,
          handlerIndex,
          suffix,
          command,
          reason,
          sharedConfigPath: sharedKeySource,
        });
      });
    });
  }
  return untrusted;
}

/**
 * Format the operator-facing launch/handover refusal naming every untrusted Codex hook, its command,
 * why it was not trusted, and the exact remediation (workspaces-vax30).
 */
export function formatCodexUntrustedHooksRefusal(subject: string, hooks: readonly CodexUntrustedHook[]): string {
  const details = hooks.map((hook) => {
    const pos = `${hook.event}[${String(hook.groupIndex)}][${String(hook.handlerIndex)}] (${hook.suffix})`;
    const cmd = hook.command !== null ? `command=${JSON.stringify(hook.command)}` : "(non-command hook)";
    return `${pos} ${cmd}: ${hook.reason} (${UNTRUSTED_HOOK_REASON_TEXT[hook.reason]})`;
  });
  const configPaths = [...new Set(hooks.map((h) => h.sharedConfigPath))];
  const configRef = configPaths.length > 0 ? configPaths.join(", ") : "~/.codex/config.toml";
  const noun = hooks.length === 1 ? "1 untrusted Codex hook" : `${String(hooks.length)} untrusted Codex hooks`;
  return `${subject}: refusing Codex launch because ${noun} in ${configRef} would stop unattended at "Hooks need review" (OpenRig never fabricates trust for user hooks or widens trust across seats): ${details.join("; ")}. Remediation: review and trust the hook once in bare codex for ${configRef} so Codex writes canonical [hooks.state] trust, or remove the hook from ${configRef}, then launch again.`;
}

function codexEventLabel(event: string): string {
  return event.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

/** `<event_label>:<group>:<handler>` -> the hash Codex computes for that authored hook now. */
function currentHookHashes(content: string): Map<string, string> {
  const out: Map<string, string> = new Map();
  let hooks: unknown;
  try {
    hooks = (parseToml(content) as Record<string, unknown>)["hooks"];
  } catch {
    return out; // unparseable file: nothing can be verified
  }
  if (!hooks || typeof hooks !== "object") return out;
  for (const [event, groups] of Object.entries(hooks as Record<string, unknown>)) {
    if (event === "state" || !Array.isArray(groups)) continue;
    const label = codexEventLabel(event);
    groups.forEach((group, gi) => {
      if (!group || typeof group !== "object") return;
      const g = group as Record<string, unknown>;
      if (!Array.isArray(g["hooks"])) return;
      g["hooks"].forEach((handler, hi) => {
        if (!handler || typeof handler !== "object") return;
        const hash = computeCodexHandlerHash(label, { matcher: g["matcher"], handler: handler as Record<string, unknown>, groupFields: g });
        if (hash) out.set(`${label}:${String(gi)}:${String(hi)}`, hash);
      });
    });
  }
  return out;
}

/**
 * The two fields of a `[hooks.state."<key>"]` record that Codex 0.162.1 reads (measured: every other
 * field is ignored, and a non-boolean `enabled` makes Codex drop every hook in the file).
 */
export interface HookStateRecord { trusted_hash?: string; enabled?: boolean }

/**
 * Every `[hooks.state."<key>"]` record, read from the PARSED document, so text that merely looks
 * like a record (inside a multiline string, a comment) is never mistaken for one. An unparseable
 * file yields no records: nothing can be verified, so nothing is copied.
 */
function hookStateRecords(content: string): Map<string, HookStateRecord> {
  const out: Map<string, HookStateRecord> = new Map();
  let state: unknown;
  try {
    const hooks = (parseToml(content) as Record<string, unknown>)["hooks"];
    state = hooks && typeof hooks === "object" ? (hooks as Record<string, unknown>)["state"] : undefined;
  } catch {
    return out;
  }
  if (!state || typeof state !== "object") return out;
  for (const [key, value] of Object.entries(state as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const { trusted_hash: hash, enabled } = value as Record<string, unknown>;
    const rec: HookStateRecord = {};
    if (typeof hash === "string") rec.trusted_hash = hash;
    if (typeof enabled === "boolean") rec.enabled = enabled;
    out.set(key, rec);
  }
  return out;
}

/** Set (or, for undefined, remove) one scalar field inside an existing `[hooks.state."<key>"]` table. */
function setHookStateField(content: string, key: string, field: string, value: string | number | boolean | undefined): string {
  const header = `[hooks.state.${JSON.stringify(key)}]`;
  const lines = content.split("\n");
  const table = findTomlTable(lines, header);
  if (table === null) return content;
  const headerIndex = table.headerIndex;
  const atDocumentLevel = lineStartsAtDocumentLevel(lines.join("\n"));
  const at = lines.findIndex((line, i) => i > headerIndex && i < table.end && atDocumentLevel[i] && new RegExp(`^\\s*${field}\\s*=`).test(line));
  if (value === undefined) {
    if (at >= 0) lines.splice(at, 1);
  } else if (at >= 0) {
    lines[at] = `${field} = ${JSON.stringify(value)}`;
  } else {
    lines.splice(headerIndex + 1, 0, `${field} = ${JSON.stringify(value)}`);
  }
  return lines.join("\n");
}

/**
 * A seat record needs nothing when it holds the shared hash and is off wherever the shared record is
 * off. "Disabled wins": `enabled = false` flows from shared to seat, but a seat-local
 * `enabled = false` is Jim's setting for that seat and is never cleared or overwritten.
 */
const seatRecordIsCurrent = (seat: HookStateRecord | undefined, shared: HookStateRecord): boolean =>
  !!seat && seat.trusted_hash === shared.trusted_hash && !(shared.enabled === false && seat.enabled !== false);

/** A mirror write is kept only when the PARSED candidate holds the seat record as meant (see seatRecordIsCurrent). */
export const mirrorWriteIsAccepted = (candidate: string, seatKey: string, shared: HookStateRecord): boolean =>
  seatRecordIsCurrent(hookStateRecords(candidate).get(seatKey), shared);

export function planCodexHookTrustMirror(
  content: string,
  sharedKeySource: string,
  seatKeySource: string,
): { content: string; copies: CodexHookTrustCopy[]; untrustedHooks: CodexUntrustedHook[] } {
  if (sharedKeySource === seatKeySource) return { content, copies: [], untrustedHooks: [] };
  const records = hookStateRecords(content);
  const current = currentHookHashes(content);
  const copies: CodexHookTrustCopy[] = [];
  let next = content;
  for (const [key, shared] of records) {
    if (!key.startsWith(`${sharedKeySource}:`)) continue;
    const suffix = key.slice(sharedKeySource.length);
    const sharedHash = shared.trusted_hash;
    const want = current.get(suffix.slice(1));
    if (typeof sharedHash !== "string" || want === undefined || sharedHash !== want) continue; // unverifiable: copy nothing
    const seatKey = `${seatKeySource}${suffix}`;
    const have = records.get(seatKey);
    // The seat record carries the shared record's own hash (never a recomputed value: Codex stays the
    // only arbiter) and, when the shared hook is switched off, that `enabled = false` too.
    if (seatRecordIsCurrent(have, shared)) continue;
    // Header-shaped text for a seat record the parsed document does not hold is a string (or comment) that
    // mimics one. Nothing is created beside it: that is the OF-42 re-check's accepted fail-closed outcome.
    if (have === undefined && content.split("\n").some((line) => line.trim() === `[hooks.state.${JSON.stringify(seatKey)}]`)) continue;
    let candidate = upsertCodexHookTrust(next, seatKey, sharedHash);
    if (shared.enabled === false) candidate = setHookStateField(candidate, seatKey, "enabled", false);
    // A seat record the text could not express (an unusual header form, a fake header inside a
    // string) must not be written into: the parsed result has to be the record we meant.
    if (!mirrorWriteIsAccepted(candidate, seatKey, shared)) continue;
    next = candidate;
    copies.push({ key: seatKey, hash: sharedHash, action: have === undefined ? "copied" : "replaced" });
  }
  for (const { key, hash } of codexActivityHookTrustRecords(next, seatKeySource)) {
    next = upsertVerifiedCodexHookTrust(next, key, hash);
  }
  const untrustedHooks = findUntrustedCodexHooks(next, sharedKeySource, seatKeySource);
  return { content: next, copies, untrustedHooks };
}

export function mirrorCodexHookTrust(content: string, sharedKeySource: string, seatKeySource: string): string {
  return planCodexHookTrustMirror(content, sharedKeySource, seatKeySource).content;
}

// One writer per config file in this process; the write itself is temp + rename so a Codex
// starting in another seat never reads a truncated file.
const configWrites: Map<string, Promise<unknown>> = new Map();

async function syncSeatHookTrust(
  seatFs: CodexSeatHomeFs,
  credentialFiles: CredentialFileReader,
  home: string,
  log: (message: string) => void,
  policy: CodexConfigWritePolicy,
  skipWriteOnUntrustedHooks: boolean,
): Promise<{ mirrored: boolean; untrustedHooks: CodexUntrustedHook[] }> {
  const seatConfig = path.join(home, "config.toml");
  const stat = await seatFs.lstat(seatConfig).catch(() => null);
  if (!stat?.isSymbolicLink()) return { mirrored: false, untrustedHooks: [] }; // a seat-owned config carries its own trust
  const sharedKeySource = await seatFs.realpath(seatConfig);
  const seatKeySource = path.join(await seatFs.realpath(home), "config.toml");
  // OF-183: the seat's config.toml is a symlink to the SHARED file, and this mirror edits the file it points at. A
  // daemon that is not the host's installed one leaves it alone (the seat then asks for hook trust natively).
  // Read-only audit still catches genuinely untrusted hooks (missing/stale/unmodelled) without mutating host config.
  const decision = policy.decide(sharedKeySource);
  if (!decision.allowed) {
    log(`[openrig] codex seat hook trust not mirrored: ${decision.reason}`);
    const sharedRead = credentialFiles.read(sharedKeySource, CODEX_CONFIG_POLICY);
    if (!sharedRead.ok) {
      if (sharedRead.problem === "missing") return { mirrored: false, untrustedHooks: [] };
      throw new CredentialFileRefusedError(sharedKeySource, sharedRead.problem, sharedRead.message);
    }
    const untrustedHooks = findUntrustedCodexHooks(sharedRead.content, sharedKeySource, seatKeySource)
      .filter((hook) => hook.reason !== "mirror_write_rejected");
    return { mirrored: false, untrustedHooks };
  }
  const { guardedFiles } = seatFs;
  const run = (configWrites.get(sharedKeySource) ?? Promise.resolve()).catch(() => undefined).then(() => {
    // workspaces-o9o.182: the shared config is judged by its rule (CODEX_CONFIG_POLICY: this user's plain file, one name, no group/other
    // write, capped) before it is changed, keeps its own mode, and is replaced by a fresh file, never written through a link.
    const observed: {
      before: string | null;
      copies: ReturnType<typeof planCodexHookTrustMirror>["copies"];
      untrustedHooks: CodexUntrustedHook[];
    } = { before: null, copies: [], untrustedHooks: [] };
    let result: ReturnType<typeof rewriteGuardedFileWith>;
    try {
      result = rewriteGuardedFileWith(guardedFiles, sharedKeySource, CODEX_CONFIG_POLICY, (content) => {
        observed.before = content;
        if (content === null) return null;
        const plan = planCodexHookTrustMirror(content, sharedKeySource, seatKeySource);
        observed.copies = plan.copies;
        observed.untrustedHooks = plan.untrustedHooks;
        // workspaces-vax30: on launch/handover paths that refuse when untrusted hooks exist, leave the shared
        // config.toml byte-identical instead of partially writing records right before refusing.
        if (skipWriteOnUntrustedHooks && plan.untrustedHooks.length > 0) return content;
        return plan.content;
      });
    } catch (err) {
      log(`[openrig] codex seat hook trust not mirrored: ${err instanceof Error ? err.message : String(err)}`);
      if (observed.before !== null) {
        return { mirrored: false, untrustedHooks: findUntrustedCodexHooks(observed.before, sharedKeySource, seatKeySource) };
      }
      throw err;
    }
    if (!result.ok) {
      log(`[openrig] codex seat hook trust not mirrored: ${result.message}`);
      if (observed.before !== null) {
        return { mirrored: false, untrustedHooks: findUntrustedCodexHooks(observed.before, sharedKeySource, seatKeySource) };
      }
      if (result.problem === "missing") return { mirrored: false, untrustedHooks: [] };
      throw new CredentialFileRefusedError(sharedKeySource, result.problem, result.message);
    }
    if (!result.written) return { mirrored: false, untrustedHooks: observed.untrustedHooks };
    // Logged after the rename, so a line never names trust that was not written.
    for (const c of observed.copies) log(`[openrig] codex seat hook trust ${c.action}: ${c.key} ${c.hash} (from ${sharedKeySource})`);
    return { mirrored: true, untrustedHooks: observed.untrustedHooks };
  });
  configWrites.set(sharedKeySource, run);
  return run;
}

/** The seat links this module makes and keeps only to a shared file that passes its policy (SEAT_CREDENTIAL_LINKS). */
const SEAT_FILE_LINKS: Readonly<Record<string, SeatCredentialLink>> = { "auth.json": "codex-auth", "config.toml": "codex-config" };
const JUDGED_SEAT_LINKS: Readonly<Record<SeatCredentialLink, string>> = {
  "codex-auth": "the shared Codex login",
  "codex-config": "the shared Codex config",
  "pi-auth": "the operator's Pi login",
  "pi-models": "the operator's Pi models",
};

/**
 * Why the seat's auth.json must not be linked or kept, as the error that stops the launch, or null (o9o.151 F2; attempt-3 rulings).
 * Judged through the CredentialFileReader port, without reading the login. The destination first, whether or not a shared source
 * exists (ruling (b)): an existing link must be the one OpenRig makes, to the shared login, and that login must pass the codex-auth
 * policy; a seat's own auth.json is judged as it is. An absent destination: the shared login is judged before it is linked. A link
 * someone made is never replaced.
 */
async function seatLinkRefusal(seatFs: CodexSeatHomeFs, credentialFiles: CredentialFileReader, link: SeatCredentialLink, source: string, dest: string): Promise<CredentialFileRefusedError | null> {
  const what = JUDGED_SEAT_LINKS[link];
  const destVerdict = credentialFiles.inspect(dest, seatCredentialLinkPolicy(link, source));
  const pointsAt = await seatFs.readlink(dest).then((at) => path.resolve(path.dirname(dest), at)).catch(() => null);
  const wrongLink = (at: string) => new CredentialFileRefusedError(dest, "unexpected_link_target",
    `${dest} is a link to ${at}, not to ${what} ${source}; OpenRig does not replace a link someone made: remove it (OpenRig links ${what} at the next launch) or point it at ${source}`);
  if (!destVerdict.ok && destVerdict.problem === "unexpected_link_target") return wrongLink(pointsAt ?? "(unreadable)");
  if (!destVerdict.ok && destVerdict.problem !== "missing") return new CredentialFileRefusedError(dest, destVerdict.problem, destVerdict.message);
  // "missing" is an absent name, or a dangling link (its target is gone): a dangling link is still judged by where it points.
  if (!destVerdict.ok && pointsAt !== null && pointsAt !== source) return wrongLink(pointsAt);
  // The shared login is judged ITSELF, whatever the destination verdict (Jim, via the CoS 17:47Z): a seat link that resolves to the
  // same real file as a shared auth.json which is itself a symlink would otherwise pass. A link at the shared path refuses.
  // The asymmetry (CoS 18:50Z): codex-auth's policy refuses a link at the shared auth.json (a login, Jim's rule); codex-config's
  // policy follows a dotfiles link at the shared config.toml (configuration, OF-42) and judges its real target. Never chmod-ed.
  const sourceVerdict = credentialFiles.inspect(source, SEAT_CREDENTIAL_LINKS[link].policy);
  if (!sourceVerdict.ok && sourceVerdict.problem !== "missing") {
    return new CredentialFileRefusedError(source, sourceVerdict.problem, `not linking the seat to ${what}: ${sourceVerdict.message}`);
  }
  return null;
}

async function linkIfMissing(seatFs: CodexSeatHomeFs, source: string, dest: string): Promise<boolean> {
  try {
    await seatFs.lstat(dest);
    return false; // already present — never overwrite a working seat home
  } catch {
    await seatFs.symlink(source, dest);
    return true;
  }
}

/**
 * Per-seat packages dir: shared everything EXCEPT the app-server-daemon
 * management state. `current` is rooted inside the seat home so one seat's
 * daemon install/update can never repoint a link another seat depends on.
 * Returns labels of seats-linked entries for reporting.
 */
async function seedSeatPackages(seatFs: CodexSeatHomeFs, home: string, shared: string): Promise<string[]> {
  const sharedPkgs = path.join(shared, "packages");
  const sharedAsd = path.join(sharedPkgs, "app-server-daemon");
  const linked: string[] = [];
  try {
    await seatFs.lstat(path.join(sharedAsd, "releases"));
  } catch {
    return linked; // no managed daemon on the shared home — nothing to seed
  }
  const seatPkgs = path.join(home, "packages");
  const seatAsd = path.join(seatPkgs, "app-server-daemon");
  await seatFs.mkdir(seatAsd, { recursive: true });

  // heavy, immutable payload: one directory, one link
  if (await linkIfMissing(seatFs, path.join(sharedAsd, "releases"), path.join(seatAsd, "releases")))
    linked.push("packages/app-server-daemon/releases");

  // small mutable housekeeping: copied so one seat's update never writes the
  // shared file
  for (const small of ["auto-update-version"] as const) {
    const src = path.join(sharedAsd, small);
    const dest = path.join(seatAsd, small);
    try {
      await seatFs.copyFile(src, dest);
      linked.push(`packages/app-server-daemon/${small}`);
    } catch {
      // absent — fine
    }
  }

  // `current`: absolute, rooted INSIDE the seat home (via its releases link).
  // Version source of truth: the shared current link if it resolves, else the
  // newest release dir.
  let version: string | null;
  try {
    const sharedCurrent = await seatFs.readlink(path.join(sharedAsd, "current"));
    const byName = path.basename(sharedCurrent);
    await seatFs.lstat(path.join(sharedAsd, "releases", byName));
    version = byName;
  } catch {
    const releases = await seatFs.readdir(path.join(sharedAsd, "releases")).catch(() => []);
    version = releases.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop() ?? null;
  }
  if (version) {
    const dest = path.join(seatAsd, "current");
    try {
      await seatFs.lstat(dest);
    } catch {
      await seatFs.symlink(path.join(seatAsd, "releases", version), dest);
      linked.push("packages/app-server-daemon/current");
    }
  }

  // every other top-level packages entry links straight through
  const otherPkgs = await seatFs.readdir(sharedPkgs).catch(() => [] as string[]);
  for (const entry of otherPkgs) {
    if (entry === "app-server-daemon") continue;
    const src = path.join(sharedPkgs, entry);
    if (await linkIfMissing(seatFs, src, path.join(seatPkgs, entry)))
      linked.push(`packages/${entry}`);
  }
  return linked;
}

/**
 * Create (idempotently) the per-seat codex home under
 * `<openrigHome>/codex-seats/<session>` seeded from the shared codex home.
 * Missing shared entries are skipped (a minimal codex install still works;
 * codex creates its own session/state files inside the home).
 */
export async function ensureCodexSeatHome(
  sessionName: SessionName,
  /** credentialFiles (o9o.151): how the seat's auth.json link and the shared login are judged; required, wired by the launchers. */
  opts: { host: Pick<HostEnvironment, "homeDir" | "openrigHome">; openrigHome?: string | undefined; sharedCodexHome?: string | undefined; log?: (message: string) => void; configWritePolicy?: CodexConfigWritePolicy; credentialFiles: CredentialFileReader; fs: CodexSeatHomeFs; clock: Clock; skipWriteOnUntrustedHooks?: boolean },
): Promise<CodexSeatHome> {
  const seatFs = opts.fs;
  const openrigHome = opts.openrigHome ?? opts.host.openrigHome();
  const shared = resolveSharedCodexHome(opts.sharedCodexHome, opts.host.homeDir());
  const home = codexSeatHomePath(openrigHome, sessionName);

  // hfdb.3 umask fix: the seat home is made 0700 whatever the daemon's umask (the Sparky unit runs UMask=0002, which made it 0775, and
  // the socket launch's closed-home check then sent the seat to paste). The parent is made only when missing and keeps its own mode; an
  // existing home is untouched here. A parent that is not a folder still fails as ENOTDIR on the home itself (o5hv names that error);
  // a non-directory at the seat home itself refuses immediately rather than treating EEXIST as an existing directory (workspaces-jbbpg).
  let made = await seatFs.makeFolder(home, 0o700);
  if (made.kind === "parent_missing") {
    await seatFs.mkdir(path.dirname(home), { recursive: true });
    made = await seatFs.makeFolder(home, 0o700);
  }
  if (made.kind === "parent_missing" || made.kind === "not_a_directory") {
    throw new Error(made.message);
  }

  const linked: string[] = [];
  let seatOwnAuthCopy = false;
  for (const entry of SYMLINKED_ENTRIES) {
    const source = path.join(shared, entry);
    const dest = path.join(home, entry);
    // workspaces-o9o.151 (verify-sec2 F2, attempt-3 rulings): the seat's auth.json is made and kept only as a link to a shared login
    // that passes the codex-auth policy (SEAT_CREDENTIAL_LINKS codex-auth), judged before the shared source is even looked for, so an
    // existing seat file or link is judged whether or not a shared login exists. A refusal is its own error kind: the launchers stop
    // the launch on it instead of falling back to the shared home.
    // o9o.160: the seat's config.toml (it chooses the provider credential) is made and kept the same way, under codex-config.
    const judged = SEAT_FILE_LINKS[entry];
    if (judged) {
      const refusal = await seatLinkRefusal(seatFs, opts.credentialFiles, judged, source, dest);
      if (refusal) throw refusal;
      if (entry === "auth.json") seatOwnAuthCopy = (await seatFs.lstat(dest).catch(() => null))?.isFile() === true;
    }
    try {
      await seatFs.lstat(source);
    } catch {
      continue; // absent on the shared home — skip silently
    }
    if (await linkIfMissing(seatFs, source, dest)) linked.push(entry);
  }
  linked.push(...(await seedSeatPackages(seatFs, home, shared)));
  // Every launch, not only on creation: trust given after the home was made carries over too.
  const hookSync = await syncSeatHookTrust(
    seatFs,
    opts.credentialFiles,
    home,
    opts.log ?? ((message) => { console.log(message); }),
    opts.configWritePolicy ?? unrestrictedCodexConfigWrites,
    opts.skipWriteOnUntrustedHooks ?? false,
  );

  // Profile fragments are COPIED (see module doc): per-seat canonical path,
  // per-seat identity edits stay seat-local.
  const copiedProfiles: string[] = [];
  const refusedProfiles: string[] = [];
  const warnings: string[] = [];
  const log = opts.log ?? ((message: string) => { console.log(message); });
  const say = (message: string): void => { log(message); warnings.push(message); };
  if (seatOwnAuthCopy) say(`codex seat home ${home}: this seat has its own regular auth.json. If copied from the operator's login, it can become stale after that login refreshes; a local login-status check cannot prove the server accepts it. Ask the operator to run codex login in this seat's Codex home if refresh is refused.`);

  // config.toml is symlinked into every seat and is read without `-p`, so an identity variable set there reaches every
  // codex seat whatever its profile (OF-115). It is the operator's own file and carries the trust and settings every
  // seat needs, so it is reported, not withheld.
  const sharedConfigPath = path.join(shared, "config.toml");
  // workspaces-o9o.182: read under its rule through the port (a FIFO cannot hang the launch; a file another user wrote is not scanned
  // as if it were the operator's). A missing one is silent; a refused one is said.
  const sharedRead = opts.credentialFiles.read(sharedConfigPath, CODEX_CONFIG_POLICY);
  if (!sharedRead.ok && sharedRead.problem !== "missing") say(`codex seat home ${home}: the shared config was not scanned for identity variables: ${sharedRead.message}`);
  const sharedConfig = sharedRead.ok ? sharedRead.content : null;
  const sharedConfigVars = sharedConfig === null ? [] : codexProfileIdentityVars(sharedConfig);
  if (sharedConfigVars.length > 0) {
    say(`codex seat home ${home}: the shared ${sharedConfigPath} sets ${sharedConfigVars.join(", ")}, which every codex seat reads; remove it from that file`);
  }

  let entries: string[] = [];
  try {
    entries = await seatFs.readdir(shared);
  } catch {
    // no shared codex home at all — the seat home exists but is empty;
    // codex will bootstrap it.
  }
  for (const entry of entries) {
    if (!entry.endsWith(".config.toml")) continue;
    const source = path.join(shared, entry);
    // workspaces-o9o.182 (verify-sec2): no lstat pre-filter. A shared profile that is a link or not a regular file is refused BY NAME
    // through the policy below (the read refuses it and says why), never silently left out.
    const dest = path.join(home, entry);
    const existing = await seatFs.lstat(dest).catch(() => null);
    if (existing) {
      // Copy-once stays, but a copy that carries a seat identity is moved aside on every launch (OF-43); a
      // clean shared source is then copied fresh below. A symlink is read through (OF-115): an operator's link to a
      // file that carries identity is moved aside as the link, never followed or rewritten.
      const symlink = existing.isSymbolicLink();
      if (!existing.isFile() && !symlink) continue;
      // workspaces-o9o.182: read through the port, a link followed to its judged real file (OF-115 reads through one), so a FIFO cannot
      // hang the launch and another user's file is not taken for the seat's. One the rule refuses is kept as it is, and that is said.
      const destRead = opts.credentialFiles.read(dest, { ...CODEX_PROFILE_POLICY, followLinks: true });
      if (!destRead.ok) {
        if (destRead.problem !== "missing") say(`codex seat home ${home}: profile ${entry} was not checked for identity variables: ${destRead.message}`);
        continue;
      }
      const vars = codexProfileIdentityVars(destRead.content);
      if (vars.length === 0) continue;
      await moveAsideUnique(seatFs, dest, symlink, opts.clock);
      refusedProfiles.push(entry);
      say(`codex seat home ${home}: moved profile ${entry} aside; it sets ${vars.join(", ")}, which would give the seat another identity`);
    }
    // workspaces-o9o.182: the shared profile is read under its rule through the port (a plain file of this user's, one name, no group/other
    // write, capped); one it refuses is not copied, and that is said.
    const sourceRead = opts.credentialFiles.read(source, CODEX_PROFILE_POLICY);
    if (!sourceRead.ok) {
      say(`codex seat home ${home}: did not copy profile ${entry}: ${sourceRead.message}`);
      continue;
    }
    const sourceText = sourceRead.content;
    const vars = codexProfileIdentityVars(sourceText);
    if (vars.length > 0) {
      if (!refusedProfiles.includes(entry)) refusedProfiles.push(entry);
      say(`codex seat home ${home}: did not copy profile ${entry}; it sets ${vars.join(", ")}, which would give the seat another identity, so a launch with -p ${entry.replace(/\.config\.toml$/, "")} finds no profile file`);
      continue;
    }
    // The copy is the text judged above, written 0600 as a fresh file renamed into place: never through a link planted at dest after the
    // check above, and never wider than the operator's own login files.
    writeReplacingWith(seatFs.guardedFiles, dest, sourceText, 0o600);
    copiedProfiles.push(entry);
  }

  return { path: home, linked, copiedProfiles, refusedProfiles, warnings, untrustedHooks: hookSync.untrustedHooks };
}
