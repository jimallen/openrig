// Resolve the CURRENT OCCUPANT's provider record through the registered pane and its verified
// process identity. Transcript metadata is consulted only after that physical/occupant join holds.
// A registry token is continuity metadata, not live identity, and transcript recency is never an
// identity tie-breaker: a deliberately retained predecessor may keep writing forever.

import { dirname, join } from "node:path";
import { commandHead, readableCommand } from "../command-head.js";
import { parseSqliteUtcMs } from "../sqlite-time.js";
import type { SessionName } from "../session-name.js";
import { programOfNative } from "../runtime.js";

export interface ProcessRow {
  pid: number;
  ppid: number;
  command: string;
  /** OPR.0.5.3.10 — the process start stamp (domain/process-start-stamp.ts), the identity half
   *  of pid+start-time: pid reuse changes it, so consumers can invalidate
   *  cached per-pid answers without another spawn. Optional: injected legacy
   *  rows without it fall back to the resolver's TTL bound. */
  startedAt?: string;
}

export interface CurrentGenerationDeps {
  getPanePid: (sessionTarget: string) => Promise<number | null>;
  listProcesses: () => Promise<ProcessRow[]>;
  /** Codex: thread id for a live codex pid (the logs join; async post-F1).
   *  `identity` = the census row's startedAt (pid+start-time reuse guard). */
  readThreadIdByPid: (pid: number, identity?: string) => Promise<string | undefined> | string | undefined;
}

export type CurrentRecordResolution =
  | { ok: true; id: string }
  | { ok: false; reason: string };

export interface ClaudeOccupantRecordInput {
  sessionName: SessionName;
  generation: string | null;
  occupantBootAt: string | null;
  binding: { tmuxSession: SessionName | null; tmuxPane: string | null } | null;
  identity: {
    verdict: string;
    sessionName: string | null;
    observedAt: string;
    evidence: { registeredPane: string | null; observedPid: number | null };
  } | null;
  sidecar: {
    session_id?: string;
    session_name?: string;
    transcript_path?: string;
    sampled_at?: string;
    occupant_generation?: string;
  } | null;
}

export type ClaudeRecordSelection =
  | { ok: true; id: string; path: string; source: "generation-sidecar" | "verified-pane-argument" }
  | { ok: false; reason: string };

/** Descendants of `parentPid` whose command matches `matches`, breadth-first. (Deliberately local:
 *  the two existing walkers are module-private in the codex adapter and the refresher; a shared
 *  extraction is a cleanup for calmer water.) */
function findDescendants(processes: ProcessRow[], parentPid: number, matches: (command: string) => boolean): number[] {
  const byParent: Map<number, ProcessRow[]> = new Map();
  for (const p of processes) {
    const list = byParent.get(p.ppid) ?? [];
    list.push(p);
    byParent.set(p.ppid, list);
  }
  const out: number[] = [];
  const queue = [parentPid];
  while (queue.length > 0) {
    const pid = queue.shift();
    if (pid === undefined) break;
    for (const child of byParent.get(pid) ?? []) {
      if (matches(child.command)) out.push(child.pid);
      queue.push(child.pid);
    }
  }
  return out;
}

function commandBasenameIs(name: string): (command: string) => boolean {
  return (command) => commandHead(command).trim().split(/\s+/).filter(Boolean).some(wordIs(name));
}

function wordIs(name: string): (word: string) => boolean {
  return (word) => word.replace(/^['"]|['"]$/g, "").split("/").pop() === name;
}

/** The conversation a process under the pane was launched with, or undefined. */
function launchedConversation(processes: ProcessRow[], pid: number): string | undefined {
  const command = readableCommand(processes.find((p) => p.pid === pid)?.command ?? "", wordIs(programOfNative("claude-code")));
  const match = (/--session-id[= ]([0-9a-f-]{36})/.exec(command)) ?? (/--resume[= ]([0-9a-f-]{36})/.exec(command));
  return match?.[1];
}

/** The pane process's Claude session-id LAUNCH ARGUMENT. It is authoritative only after the caller
 *  verifies the canonical binding and current pane identity. A current-generation sidecar may
 *  supersede it after a provider-internal session rollover. */
export async function paneClaudeSessionIdArgument(
  sessionTarget: string,
  deps: Pick<CurrentGenerationDeps, "getPanePid" | "listProcesses">,
): Promise<CurrentRecordResolution> {
  const panePid = await deps.getPanePid(sessionTarget);
  if (!panePid) return { ok: false, reason: `no live pane pid for ${sessionTarget}` };
  const processes = await deps.listProcesses();
  const claudePids = findDescendants(processes, panePid, commandBasenameIs(programOfNative("claude-code")));
  if (claudePids.length === 0) return { ok: false, reason: `no claude process under the live pane of ${sessionTarget}` };
  const ids: Set<string> = new Set();
  for (const pid of claudePids) {
    const id = launchedConversation(processes, pid);
    if (id) ids.add(id);
  }
  const [onlyId] = ids;
  if (ids.size === 1 && onlyId !== undefined) return { ok: true, id: onlyId };
  if (ids.size > 1) return { ok: false, reason: `multiple claude session ids under the live pane of ${sessionTarget}: ${[...ids].join(", ")}` };
  return { ok: false, reason: `live claude process under ${sessionTarget} carries no --session-id/--resume argument` };
}

/**
 * Resolve a Claude record only after the canonical seat's current occupant is joined to its
 * registered pane and the pane's PID still matches the durable identity verdict. The pane's launch
 * argument is the legacy identity anchor. A generation-stamped sidecar may supersede it after a
 * provider-internal session rollover; an unstamped sidecar may locate files but cannot override it.
 */
export async function resolveIdentityVerifiedClaudeRecord(
  input: ClaudeOccupantRecordInput,
  deps: Pick<CurrentGenerationDeps, "getPanePid" | "listProcesses">,
  isReadableRecord: (path: string) => boolean,
): Promise<ClaudeRecordSelection> {
  if (!input.generation) {
    return { ok: false, reason: `current occupant generation is unknown for ${input.sessionName}` };
  }
  // occupant_tenures.boot_at is a zone-less SQLite UTC stamp; a bare Date.parse would read it as local time.
  const bootAtMs = input.occupantBootAt ? parseSqliteUtcMs(input.occupantBootAt) : NaN;
  if (!Number.isFinite(bootAtMs)) {
    return { ok: false, reason: `current occupant boot time is unknown for ${input.sessionName}` };
  }
  const binding = input.binding;
  if (!binding?.tmuxPane || binding.tmuxSession !== input.sessionName) {
    return { ok: false, reason: `no canonical tmux pane binding for ${input.sessionName}` };
  }
  const identity = input.identity;
  if (identity?.verdict !== "verified") {
    return { ok: false, reason: `no verified pane identity for ${input.sessionName}${identity ? ` (verdict ${identity.verdict})` : ""}` };
  }
  if (identity.sessionName !== input.sessionName) {
    return { ok: false, reason: `verified identity names ${identity.sessionName ?? "no session"}, not ${input.sessionName}` };
  }
  if (identity.evidence.registeredPane !== binding.tmuxPane) {
    return { ok: false, reason: `verified identity's registered pane does not match binding ${binding.tmuxPane}` };
  }
  const observedAt = Date.parse(identity.observedAt);
  if (!Number.isFinite(observedAt) || observedAt < bootAtMs) {
    return { ok: false, reason: `verified pane identity predates occupant generation ${input.generation}` };
  }
  if (identity.evidence.observedPid === null) {
    return { ok: false, reason: `verified pane identity carries no observed pid for ${input.sessionName}` };
  }
  const panePid = await deps.getPanePid(binding.tmuxPane);
  if (!panePid) return { ok: false, reason: `registered pane ${binding.tmuxPane} has no live pid` };
  if (panePid !== identity.evidence.observedPid) {
    return {
      ok: false,
      reason: typeof identity.evidence.observedPid === "number" && typeof panePid === "number"
        ? `registered pane pid changed since identity verification (${String(identity.evidence.observedPid)} -> ${String(panePid)})`
        : "registered pane pid changed since identity verification; pid details unavailable",
    };
  }

  const processes = await deps.listProcesses();
  const claudePids = findDescendants(processes, panePid, commandBasenameIs(programOfNative("claude-code")));
  if (claudePids.length === 0) {
    return { ok: false, reason: `no claude process under verified pane ${binding.tmuxPane}` };
  }
  const paneIds: Set<string> = new Set();
  for (const pid of claudePids) {
    const id = launchedConversation(processes, pid);
    if (id) paneIds.add(id);
  }
  const [paneId] = paneIds;
  if (paneId === undefined) {
    return { ok: false, reason: `claude process under verified pane ${binding.tmuxPane} carries no session id` };
  }
  if (paneIds.size > 1) {
    return { ok: false, reason: `multiple claude session ids under verified pane ${binding.tmuxPane}: ${[...paneIds].join(", ")}` };
  }
  const sidecar = input.sidecar;
  const sidecarPath = cleanString(sidecar?.transcript_path);
  const sidecarId = cleanString(sidecar?.session_id);
  const sidecarGeneration = cleanString(sidecar?.occupant_generation);

  // A current-generation sidecar is the supported provider-rollover signal. Its generation stamp
  // comes from the managed occupant's launch environment, so a retained predecessor carries its
  // old generation even when its launch-time --name aliases the canonical seat.
  if (sidecarGeneration === input.generation && sidecarId && sidecarPath) {
    const sampledAt = Date.parse(cleanString(sidecar?.sampled_at) ?? "");
    if (
      sidecar?.session_name === input.sessionName
      && Number.isFinite(sampledAt)
      && sampledAt >= bootAtMs
      && isReadableRecord(sidecarPath)
    ) {
      return { ok: true, id: sidecarId, path: sidecarPath, source: "generation-sidecar" };
    }
  }

  // Legacy sidecars have no occupant-generation stamp. They may locate the project transcript
  // directory, but the verified pane's own launch id chooses the file. No registry token and no
  // mtime participate in this decision.
  if (sidecarPath) {
    const panePath = sidecarId === paneId ? sidecarPath : join(dirname(sidecarPath), `${paneId}.jsonl`);
    if (isReadableRecord(panePath)) {
      return { ok: true, id: paneId, path: panePath, source: "verified-pane-argument" };
    }
  }
  return {
    ok: false,
    reason: `verified occupant ${input.generation} resolves native session ${paneId}, but its transcript is unreadable`,
  };
}

function cleanString(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** The live codex occupant's thread id, via its own pid's log join — bypasses the stored resume
 *  token entirely (the stored token is exactly what went stale on the specimen class). */
export async function resolveLiveCodexThreadId(
  sessionTarget: string,
  deps: CurrentGenerationDeps,
): Promise<CurrentRecordResolution> {
  const panePid = await deps.getPanePid(sessionTarget);
  if (!panePid) return { ok: false, reason: `no live pane pid for ${sessionTarget}` };
  const processes = await deps.listProcesses();
  const codexPids = findDescendants(processes, panePid, commandBasenameIs("codex"));
  if (codexPids.length === 0) return { ok: false, reason: `no codex process under the live pane of ${sessionTarget}` };
  const ids: Set<string> = new Set();
  for (const pid of codexPids) {
    const threadId = await deps.readThreadIdByPid(pid, processes.find((p) => p.pid === pid)?.startedAt);
    if (threadId) ids.add(threadId);
  }
  const [onlyId] = ids;
  if (ids.size === 1 && onlyId !== undefined) return { ok: true, id: onlyId };
  if (ids.size > 1) return { ok: false, reason: `multiple codex threads under the live pane of ${sessionTarget}` };
  return { ok: false, reason: `live codex process under ${sessionTarget} yielded no thread id from its logs` };
}

export type CodexRecordSelection =
  | { ok: true; id: string; path: string }
  | { ok: false; reason: string; code?: "record_identity_mismatch" | "record_unreadable" };

/** An adapter's bounded first-line read; an unreadable file is distinct from a readable, wrong header. */
export type CodexRolloutHeaderRead = { kind: "readable"; text: string } | { kind: "unreadable"; detail: string };

/** The seat's current occupant and the identity evidence for it: the same facts the Claude resolver joins, without a sidecar (Codex has
 *  none; its record is joined through the live process instead). */
export type CodexOccupantRecordInput = Omit<ClaudeOccupantRecordInput, "sidecar">;

/** The occupant as it stands now, re-read once the thread is resolved: an occupant or a binding that changed meanwhile is no answer. */
export interface CodexOccupantNow {
  generation(): string | null;
  pane(): string | null;
}

/**
 * The thread of a Codex seat's CURRENT occupant (workspaces-43k2.59 F412): only after the occupant is joined to its canonical pane
 * binding, that pane holds a verified identity for this seat observed after the occupant booted, and the pane's pid is still the one
 * the identity observed. The thread is then the one the pane's live codex process logs (resolveLiveCodexThreadId), and the occupant
 * and binding are re-read: if either changed while resolving, there is no answer. The generation-record route and the
 * model-divergence monitor both read a Codex record through this rule; each says the refusal in its own way.
 */
export async function resolveIdentityVerifiedCodexThread(
  input: CodexOccupantRecordInput,
  deps: CurrentGenerationDeps,
  now: CodexOccupantNow,
): Promise<CurrentRecordResolution> {
  const name = input.sessionName;
  const bootAtMs = input.occupantBootAt ? parseSqliteUtcMs(input.occupantBootAt) : Number.NaN;
  const { binding, identity } = input;
  const pane = binding?.tmuxPane ?? null;
  if (!input.generation || !binding || !pane || binding.tmuxSession !== name
    || identity?.verdict !== "verified" || identity.sessionName !== name
    || identity.evidence.registeredPane !== pane
    || !(Date.parse(identity.observedAt) >= bootAtMs)) {
    return { ok: false, reason: `No verified current occupant/pane binding for '${name}'.` };
  }
  const pid = await deps.getPanePid(pane);
  if (!pid || pid !== identity.evidence.observedPid) {
    return { ok: false, reason: `The bound pane for '${name}' no longer matches its verified occupant.` };
  }
  const live = await resolveLiveCodexThreadId(pane, { ...deps, getPanePid: () => Promise.resolve(pid) });
  if (!live.ok) return live;
  if (now.generation() !== input.generation || now.pane() !== pane || await deps.getPanePid(pane) !== pid) {
    return { ok: false, reason: `The occupant binding changed while resolving '${name}'.` };
  }
  return live;
}

/** The current Codex occupant's record: a verified live thread and a rollout whose
 *  first line identifies that same thread. A missing or mismatched header is no answer. */
export async function resolveIdentityVerifiedCodexRecord(
  input: CodexOccupantRecordInput,
  deps: CurrentGenerationDeps,
  now: CodexOccupantNow,
  rolloutOf: (threadId: string, sessionName: SessionName) => string | null,
  headerOf: (path: string) => CodexRolloutHeaderRead,
): Promise<CodexRecordSelection> {
  const thread = await resolveIdentityVerifiedCodexThread(input, deps, now);
  if (!thread.ok) return thread;
  const path = rolloutOf(thread.id, input.sessionName);
  if (!path) return { ok: false, reason: `live thread ${thread.id.slice(0, 8)}… has no readable rollout` };
  const header = headerOf(path);
  if (header.kind === "unreadable") {
    return { ok: false, reason: `Generation record for '${input.sessionName}' is unreadable: ${header.detail}`, code: "record_unreadable" };
  }
  if (!codexRolloutHeaderIdentifiesThread(header.text, thread.id)) {
    return { ok: false, reason: `The rollout header does not identify current thread '${thread.id}'.`, code: "record_identity_mismatch" };
  }
  return { ok: true, id: thread.id, path };
}

/** A rollout is a record of the live thread only when its first line says so. */
export function codexRolloutHeaderIdentifiesThread(header: string | null, threadId: string): boolean {
  if (!header?.includes("\n")) return false;
  let meta: { type?: unknown; payload?: { id?: unknown } } | null;
  try { meta = JSON.parse(header.slice(0, header.indexOf("\n"))) as { type?: unknown; payload?: { id?: unknown } } | null; }
  catch { return false; }
  return meta?.type === "session_meta" && meta.payload?.id === threadId;
}
