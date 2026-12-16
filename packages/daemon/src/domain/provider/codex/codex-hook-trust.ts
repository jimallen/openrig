// workspaces-pocg.3, hexagonal burn-down: Codex's hook trust, and the TOML text editing that records it. How Codex hashes a hook definition, which
// trust records OpenRig's activity hooks need, and how one record is put into a config.toml's text (and refused when the edit would not leave
// exactly that record). They read and write strings only: no file, process or socket. The Codex runtime adapter (src/adapters/codex-runtime-adapter.ts)
// imports them back and re-exports them, so its importers are unchanged; the domain's codex-seat-home reads them from here.
import { createHash } from "node:crypto";
import { parse as parseToml } from "smol-toml";

// ── OPR.0.4.3.33 hook-trust-autoclear ────────────────────────────────────────────────────
// Pre-write Codex's OWN hook trust record so the daemon's provisioned (unmanaged) inline
// activity hooks are trusted on every path (launch/adopt/reconcile) without a manual `/hooks`
// "Trust all" keystroke. Codex is a private impl; the key+hash below are REPRODUCED from the
// open source (RTFM, cited) and are PROVISIONAL until pinned by a byte-for-byte read-back of a
// real Codex `[hooks.state]` after `/hooks`->"Trust all" (the QA VM proof — see the unit test
// fixture marked PIN-TO-VM). A mismatch is fail-safe: Codex re-shows the gate and the launch-time
// review remains visible for the operator — never a blanket trust keystroke.
//
// RTFM sources (cite):
//   - https://developers.openai.com/codex/hooks
//   - openai/codex PR #20321 "hook trust metadata and enforcement" (merge commit 0452dca;
//     typed-identity commit ffcc9cc) — key file codex-rs/hooks/src/engine/discovery.rs.
//   - openai/codex issue #21615 (the `[hooks.state]` pre-write workaround for exactly this
//     local-wrapper-installer case) + #23259 (positional path-keying fragility).
//
// KEY — codex-rs/hooks/src/lib.rs `hook_key`:
//   `{key_source}:{event_label}:{group_index}:{handler_index}`
//   - key_source: the config source layer identity, `<CODEX_HOME>/config.toml` as loaded
//     (codex-rs/app-server/tests/suite/v2/hooks_list.rs keys `{canonicalize(config.toml)}`, but
//     measured live on 0.162.1 a symlinked seat config.toml is keyed under the SEAT path — the
//     symlink is not resolved — so each per-seat CODEX_HOME is its own key source).
//   - event_label: `hook_event_key_label()` — SessionStart→session_start,
//     UserPromptSubmit→user_prompt_submit, Stop→stop, PermissionRequest→permission_request.
//   - group_index/handler_index: positional. Our managed block writes exactly one
//     `[[hooks.<Ev>]]` group with one `[[hooks.<Ev>.hooks]]` handler (0) per event; the group
//     index counts any user `[[hooks.<Ev>]]` groups ahead of the block (codexManagedHookGroupIndex).
//     (Positional keying is a known upstream fragility (#23259); if a user pre-authored hooks
//     for the same event in the same layer our index would shift → gate reappears → fail-safe.)
//
// HASH — codex-rs/hooks/src/engine/discovery.rs `command_hook_hash`
//        → codex-rs/config/src/fingerprint.rs `version_for_toml`:
//   hash = "sha256:" + hex( sha256( canonical_json( toml_value( NormalizedHookIdentity ) ) ) )
//   NormalizedHookIdentity { event_name: <label>, #[serde(flatten)] group: MatcherGroup }
//   MatcherGroup { matcher: Option<String>, hooks: Vec<HookHandlerConfig> }
//   HookHandlerConfig::Command (codex-rs/config/src/hook_config.rs, `#[serde(tag="type")]`,
//     rename "command"): { command: String, commandWindows: Option, timeout(=timeout_sec):
//     Option<u64>, async: bool, statusMessage: Option }
//   Load-bearing serialization facts:
//     * `TomlValue::try_from` DROPS None fields (TOML has no null) → matcher / commandWindows /
//       statusMessage are omitted for our hooks; `async` is a plain bool (not Option) so
//       `async = false` IS present.
//     * event_name uses the snake_case label (session_start …), NOT the CamelCase event.
//     * `version_for_toml` converts the TomlValue → serde_json Value, `canonical_json` sorts
//       every object's keys recursively, then sha256's the COMPACT JSON bytes. serde_json's
//       compact output (no spaces, `/` unescaped, `"`/`\` JSON-escaped) matches JSON.stringify.
//   CONFIDENCE: the HASH is fully deterministic from the open source (JSON+sha256) — HIGH.
//   The KEY's exact key_source canonical form + the positional indices are what the VM
//   read-back must confirm — PROVISIONAL until then.

/** Recursively sort object keys (mirrors codex-rs fingerprint.rs `canonical_json`). */
function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue);
  if (value !== null && typeof value === "object") {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src).sort()) out[key] = canonicalizeJsonValue(src[key]);
    return out;
  }
  return value;
}

const CODEX_HOOK_EVENT_KEY_LABEL: Record<(typeof OPENRIG_ACTIVITY_HOOK_EVENTS)[number], string> = {
  SessionStart: "session_start",
  UserPromptSubmit: "user_prompt_submit",
  Stop: "stop",
  PermissionRequest: "permission_request",
};

export interface CodexHookTrustInput {
  /** Codex hook_key source identity: the config.toml path as the reading Codex loaded it. */
  keySource: string;
  /** The command as Codex DESERIALIZES it — `node "<relay>"` (no outer TOML quote delimiters). */
  command: string;
  /** Our authored hook timeout (seconds). */
  timeoutSec: number;
  /** None for our hooks; folded into the hash when present (kept for faithful reproduction). */
  matcher?: string | null;
  /** None for our hooks; folded into the hash when present. */
  statusMessage?: string | null;
  /** Positional group index within the event's matcher-group list (our hooks: 0). */
  groupIndex?: number;
  /** Positional handler index within the group's handler list (our hooks: 0). */
  handlerIndex?: number;
}

/**
 * Reproduce Codex's persisted hook trust `{ key, trusted_hash }` for one authored activity
 * hook. Pure + deterministic. See the block comment above for the full RTFM derivation and the
 * PROVISIONAL-until-VM-read-back caveat.
 */
export function computeCodexHookTrust(
  event: (typeof OPENRIG_ACTIVITY_HOOK_EVENTS)[number],
  input: CodexHookTrustInput,
): { key: string; hash: string } {
  const label = CODEX_HOOK_EVENT_KEY_LABEL[event];
  const groupIndex = input.groupIndex ?? 0;
  const handlerIndex = input.handlerIndex ?? 0;
  const key = `${input.keySource}:${label}:${String(groupIndex)}:${String(handlerIndex)}`;

  // Build NormalizedHookIdentity exactly as `TomlValue::try_from` would: None fields dropped.
  const handler: Record<string, unknown> = {
    type: "command",
    command: input.command,
    timeout: input.timeoutSec,
    async: false,
  };
  if (input.statusMessage != null) handler["statusMessage"] = input.statusMessage;
  const identity: Record<string, unknown> = { event_name: label, hooks: [handler] };
  if (input.matcher != null) identity["matcher"] = input.matcher;

  const serialized = JSON.stringify(canonicalizeJsonValue(identity));
  const hex = createHash("sha256").update(serialized, "utf8").digest("hex");
  return { key, hash: `sha256:${hex}` };
}

/**
 * OF-42: the trust hash Codex computes for ANY authored command hook (a user's own hook such
 * as bash-guard, not only OpenRig's four). The hash covers the event and the hook definition,
 * never the config path, so one value serves every key source that loads the same file.
 * Mirrors `computeCodexHookTrust`; null when the definition holds a field this reproduction
 * does not model (an unmodelled field would change Codex's hash, so no value is better than a
 * wrong one).
 */
const MODELLED_CODEX_HOOK_GROUP_KEYS = new Set(["matcher", "hooks"]);

export function computeCodexHandlerHash(
  eventLabel: string,
  group: { matcher?: unknown; handler: Record<string, unknown>; groupFields?: Record<string, unknown> },
): string | null {
  const MODELLED = new Set(["type", "command", "commandWindows", "timeout", "async", "statusMessage"]);
  if (group.groupFields && Object.keys(group.groupFields).some((k) => !MODELLED_CODEX_HOOK_GROUP_KEYS.has(k))) return null;
  const h = group.handler;
  if (h["type"] !== "command" || typeof h["command"] !== "string") return null;
  if (Object.keys(h).some((k) => !MODELLED.has(k))) return null;
  if (group.matcher != null && typeof group.matcher !== "string") return null;
  // Measured on Codex 0.162.1 (hash Codex itself wrote for `[[hooks.Stop.hooks]]` with no
  // timeout): an absent timeout hashes as 600, not as an omitted field. A group with several
  // handlers hashes each handler alone, as `{event_name, matcher?, hooks:[that handler]}`.
  const handler: Record<string, unknown> = { type: "command", command: h["command"], async: h["async"] ?? false, timeout: h["timeout"] ?? 600 };
  for (const k of ["commandWindows", "statusMessage"] as const) if (h[k] != null) handler[k] = h[k];
  const identity: Record<string, unknown> = { event_name: eventLabel, hooks: [handler] };
  if (group.matcher != null) identity["matcher"] = group.matcher;
  const hex = createHash("sha256").update(JSON.stringify(canonicalizeJsonValue(identity)), "utf8").digest("hex");
  return `sha256:${hex}`;
}

/**
 * Positional group index Codex assigns to OUR managed `[[hooks.<event>]]` group: the number of
 * `[[hooks.<event>]]` array-of-tables headers that precede the managed block in the same file.
 * Null when the managed block is absent (nothing of ours to trust).
 */
export function codexManagedHookGroupIndex(
  content: string,
  event: (typeof OPENRIG_ACTIVITY_HOOK_EVENTS)[number],
): number | null {
  const begin = content.indexOf(OPENRIG_ACTIVITY_HOOKS_BEGIN);
  if (begin === -1) return null;
  // Any TOML spelling of the header: inner whitespace, a quoted key, a trailing comment.
  const header = new RegExp(`^\\[\\[\\s*hooks\\s*\\.\\s*(?:${event}|"${event}"|'${event}')\\s*\\]\\](?:\\s*#.*)?$`);
  return content.slice(0, begin).split("\n").filter((line) => header.test(line.trim())).length;
}

/**
 * Codex's trust records for OUR managed hooks as they sit in `content`, keyed under
 * `keySource` (the config path the reading Codex loaded). The command is read back from the
 * managed block, so the records always match the block on disk. Empty when there is no block.
 */
export function codexActivityHookTrustRecords(content: string, keySource: string): { key: string; hash: string }[] {
  const begin = content.indexOf(OPENRIG_ACTIVITY_HOOKS_BEGIN);
  const end = content.indexOf(OPENRIG_ACTIVITY_HOOKS_END, begin);
  if (begin === -1 || end === -1) return [];
  const command = /^command = '([^']*)'$/m.exec(content.slice(begin, end))?.[1];
  if (command === undefined) return [];
  const records: { key: string; hash: string }[] = [];
  for (const event of OPENRIG_ACTIVITY_HOOK_EVENTS) {
    // Positional: a user's own hook for the same event ahead of our block shifts our group.
    // Writing 0:0 then would overwrite the user's trust for THEIR hook and leave ours untrusted.
    const groupIndex = codexManagedHookGroupIndex(content, event);
    if (groupIndex === null) continue;
    records.push(computeCodexHookTrust(event, { keySource, command, timeoutSec: 5, groupIndex }));
  }
  return records;
}

/**
 * OPR.0.4.3.33 — idempotent, non-clobbering, section-scoped writer for a single
 * `[hooks.state."<key>"] trusted_hash = "<hash>"` record. Mirrors upsertCodexProjectTrust:
 * find/create the exact table header, splice ONLY its `trusted_hash` line, leave every other
 * `[hooks.state]` / `[projects]` entry and the managed hook block byte-identical. Same key+hash
 * ⇒ no-op. Only ever called for OUR 4 authored hook keys (never a blanket/wildcard trust).
 */
export function upsertCodexHookTrust(content: string, key: string, hash: string): string {
  const header = `[hooks.state.${JSON.stringify(key)}]`;
  const trustLine = `trusted_hash = ${JSON.stringify(hash)}`;
  const lines = content.length > 0 ? content.split("\n") : [];
  const table = findTomlTable(lines, header);

  if (table === null) {
    const trimmed = content.trimEnd();
    const prefix = trimmed.length > 0 ? `${trimmed}\n\n` : "";
    return `${prefix}${header}\n${trustLine}\n`;
  }

  const atDocumentLevel = lineStartsAtDocumentLevel(lines.join("\n"));
  const hashIndex = lines.findIndex(
    (line, index) => index > table.headerIndex && index < table.end && atDocumentLevel[index] && line.trim().startsWith("trusted_hash"),
  );
  if (hashIndex >= 0) {
    lines[hashIndex] = trustLine;
  } else {
    lines.splice(table.headerIndex + 1, 0, trustLine);
  }

  return `${lines.join("\n").replace(/\n*$/, "\n")}`;
}

/**
 * The real `header` line of a document and the line where its table ends: both are found only on
 * lines that begin at document level (outside every string, array and inline table), so a header-shaped string never stands in for the
 * table. Null when no real header exists.
 */
export function findTomlTable(lines: readonly string[], header: string): { headerIndex: number; end: number } | null {
  const atDocumentLevel = lineStartsAtDocumentLevel(lines.join("\n"));
  const headerIndex = lines.findIndex((line, i) => atDocumentLevel[i] && line.trim() === header);
  if (headerIndex === -1) return null;
  let end = lines.length;
  for (let i = headerIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (atDocumentLevel[i] && line !== undefined && line.trim().startsWith("[")) { end = i; break; }
  }
  return { headerIndex, end };
}

// OPR.0.4.1.10 FR-A — config-layer activity-hook projection.
export const OPENRIG_ACTIVITY_HOOKS_BEGIN = "# BEGIN OPENRIG MANAGED ACTIVITY HOOKS";

export const OPENRIG_ACTIVITY_HOOKS_END = "# END OPENRIG MANAGED ACTIVITY HOOKS";

export const OPENRIG_ACTIVITY_HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "PermissionRequest"] as const;

/**
 * `upsertCodexHookTrust`, but the edit is kept only when the PARSED result holds exactly the intended record:
 * the document parses, `[hooks.state."<key>"] trusted_hash` is `hash`, and nothing else changed. Anything
 * else (a spelling of the header the line match cannot see, a scanner error, an unparseable file) writes
 * nothing and returns `content` as it was. The text edit is a convenience for keeping Jim's bytes; the
 * parser decides whether it was safe.
 */
export function upsertVerifiedCodexHookTrust(content: string, key: string, hash: string): string {
  const candidate = upsertCodexHookTrust(content, key, hash);
  if (candidate === content) return content;
  return codexHookTrustEditAccepted(content, candidate, key, hash) ? candidate : content;
}

/**
 * The acceptance rule of `upsertVerifiedCodexHookTrust`, as a pure function of the parsed documents: `candidate`
 * is acceptable iff it parses, `[hooks.state."<key>"] trusted_hash` is `hash`, and everything outside that
 * record parses to what it did in `before`. Each condition is an independent backstop against a defect in the
 * line scanner (a correct scanner never reaches them with a document that still parses), so each is pinned
 * directly on candidates a broken scanner would produce.
 */
export function codexHookTrustEditAccepted(before: string, candidate: string, key: string, hash: string): boolean {
  try {
    const without = (doc: unknown): unknown => {
      const copy = JSON.parse(JSON.stringify(doc)) as { hooks?: { state?: Record<string, unknown> } };
      if (copy.hooks?.state) {
        // This clone is only compared as JSON: undefined serializes like a deleted
        // property, including the null slot left by deletion from a JSON array.
        copy.hooks.state[key] = undefined;
        if (!Object.keys(copy.hooks.state).some((name) => name !== key)) delete copy.hooks.state; // an emptied table is no table
        if (Object.keys(copy.hooks).length === 0) delete copy.hooks;
      }
      return copy;
    };
    const parsedBefore = parseToml(before);
    const after = parseToml(candidate) as { hooks?: { state?: Record<string, { trusted_hash?: unknown }> } };
    if (after.hooks?.state?.[key]?.trusted_hash !== hash) return false;
    return JSON.stringify(without(parsedBefore)) === JSON.stringify(without(after));
  } catch {
    return false;
  }
}

/**
 * For each line, whether it BEGINS at document level — outside every string AND
 * outside every array or inline table. At document level, TOML grammar allows
 * nothing but a table header to start with `[`, so that one bit is the whole
 * header test; anywhere else a `[` is value syntax.
 *
 * Both halves were learned the hard way, each from a silent wrong answer:
 *  - strings: `\"""` inside a multiline basic string read as the string's end,
 *    promoting the next line to a header (review50-r2, 2026-09-01).
 *  - nesting: a continuation row of a multi-line array (`  [1, 2],`) read as a
 *    header, so a valid fragment was split apart and refused (review50-r2,
 *    2026-09-01). Depth is what separates the two, not the line's own text.
 */
export function lineStartsAtDocumentLevel(content: string): boolean[] {
  const out: boolean[] = [true];
  let multiline: '"""' | "'''" | null = null;
  let depth = 0;
  let i = 0;
  while (i < content.length) {
    const ch = content.charAt(i);
    if (multiline) {
      // A multiline BASIC string honours backslash escapes, so `\"""` is an
      // escaped quote followed by two more — NOT the closing delimiter. A
      // multiline LITERAL string ('''), by contrast, has no escapes at all.
      // Missing this read `\"""` as the string's end and promoted the next
      // line to a table header (review50-r2, 2026-09-01).
      if (multiline === '"""' && ch === "\\") {
        // Count an escaped newline so the line index stays aligned.
        if (content[i + 1] === "\n") out.push(false);
        i += 2;
        continue;
      }
      if (content.startsWith(multiline, i)) {
        // TOML allows one or two quote characters of the same kind directly before the closing
        // delimiter (`'''a''''` holds `a'`). Taking only three left the extras to open a phantom
        // single-line string and every later line read as nested (OF-42 N10 review B1).
        const quote = multiline === '"""' ? '"' : "'";
        i += 3;
        for (let extra = 0; extra < 2 && content[i] === quote; extra++) i += 1;
        multiline = null;
        continue;
      }
      if (ch === "\n") out.push(false);
      i += 1;
      continue;
    }
    if (content.startsWith('"""', i)) { multiline = '"""'; i += 3; continue; }
    if (content.startsWith("'''", i)) { multiline = "'''"; i += 3; continue; }
    if (ch === "#") { while (i < content.length && content[i] !== "\n") i += 1; continue; }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      // Single-line strings cannot span a newline; stopping at one keeps the
      // line index honest on malformed input instead of swallowing the rest.
      while (i < content.length && content[i] !== quote && content[i] !== "\n") {
        if (quote === '"' && content[i] === "\\") i += 1;
        i += 1;
      }
      if (content[i] === quote) i += 1;
      continue;
    }
    // A header's own brackets open and close on its line, so depth is back to 0
    // by the newline; a multi-line array leaves it raised for its whole body.
    if (ch === "[" || ch === "{") { depth += 1; i += 1; continue; }
    if (ch === "]" || ch === "}") { depth = Math.max(0, depth - 1); i += 1; continue; }
    if (ch === "\n") { out.push(depth === 0); i += 1; continue; }
    i += 1;
  }
  return out;
}
