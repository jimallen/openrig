import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveSharedDocsRoot as sharedDocsRootByRule } from "../openrig-compat.js";
import { formatHumanRefusal, parseSubprocessGuidedRefusal, printJsonRefusal, printRefusalHint } from "../daemon-refusal.js";
import fs from "node:fs";
import nodePath from "node:path";
import { Command } from "commander";
import { isTerminalState } from "@openrig/daemon/queue-states";

export type HeartbeatExecutionState =
  | "checked-out"
  | "proven-active"
  | "stalled"
  | "unproven"
  | "blocked"
  | "parked"
  | "done";

export interface HeartbeatProof {
  at: string;
  ageSeconds: number;
  line: string;
  path: string | null;
}

export interface HeartbeatItem {
  id: string;
  rig: string;
  owner: string;
  session: string;
  title: string;
  queueState: string;
  executionState: HeartbeatExecutionState;
  queueFile: string;
  checkoutAt: string | null;
  checkoutAgeSeconds: number | null;
  lastProof: HeartbeatProof | null;
  blockedOn: string | null;
}

export interface HeartbeatSummary {
  total: number;
  checkedOut: number;
  provenActive: number;
  stalled: number;
  unproven: number;
  blocked: number;
  parked: number;
  done: number;
}

export interface HeartbeatResult {
  generatedAt: string;
  sharedDocsRoot: string;
  rigFilter: string | null;
  windows: {
    firstProofSeconds: number;
    heartbeatSeconds: number;
  };
  summary: HeartbeatSummary;
  items: HeartbeatItem[];
  nudgeResults?: HeartbeatNudgeResult[];
}

export interface HeartbeatNudgeResult {
  id: string;
  session: string;
  executionState: "stalled" | "unproven";
  ok: boolean;
  message: string;
}

interface QueueEntry {
  id: string;
  rig: string;
  owner: string;
  session: string;
  title: string;
  queueState: string;
  queueFile: string;
  meta: Record<string, string>;
  body: string;
}

export interface HeartbeatOptions {
  rig?: string;
  firstProofSeconds?: number;
  heartbeatSeconds?: number;
  includeDone?: boolean;
  now?: Date;
}

export interface HeartbeatDeps {
  sharedDocsRoot?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  send?: (session: string, text: string) => Promise<{ ok: boolean; message: string; refusal?: Record<string, unknown> }>;
}

const DEFAULT_FIRST_PROOF_SECONDS = 7_200;
const DEFAULT_HEARTBEAT_SECONDS = 7_200;
const TIMESTAMP_PATTERN = String.raw`\d{4}-\d{2}-\d{2}T[\d:~]+(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?`;
const STATE_RANK: Record<HeartbeatExecutionState, number> = {
  stalled: 0,
  unproven: 1,
  blocked: 2,
  "checked-out": 3,
  "proven-active": 4,
  parked: 5,
  done: 6,
};

export function heartbeatCommand(depsOverride?: HeartbeatDeps): Command {
  const cmd = new Command("heartbeat")
    .description("Show workflow execution proof state from queue files")
    .addHelpText("after", `
Examples:
  rig heartbeat --rig openrig-pm
  rig heartbeat --rig openrig-pm --json
  rig heartbeat --rig openrig-pm --nudge

Default mode is read-only. --nudge only sends informational proof instructions
to stalled/unproven owners; it does not modify queue files or reroute work.`);

  cmd
    .option("--rig <name>", "Limit to a single rig")
    .option("--json", "JSON output for agents")
    .option("--nudge", "Send informational nudges to stalled/unproven owners")
    .option("--include-done", "Include done/handed-off queue items in output")
    .action(async (opts: { rig?: string; json?: boolean; nudge?: boolean; includeDone?: boolean }) => {
      const deps = depsOverride ?? {};
      const env = deps.env ?? process.env;
      const sharedDocsRoot = deps.sharedDocsRoot ?? resolveSharedDocsRoot(env);
      if (!sharedDocsRoot) {
        console.error("rig heartbeat: no shared-docs rigs folder. Set OPENRIG_SHARED_DOCS_ROOT to an absolute path.");
        process.exitCode = 1;
        return;
      }

      const firstProofSeconds = readPositiveInt(env["HEARTBEAT_FIRST_PROOF_WINDOW"], DEFAULT_FIRST_PROOF_SECONDS);
      const heartbeatSeconds = readPositiveInt(env["HEARTBEAT_HEARTBEAT_CADENCE"], DEFAULT_HEARTBEAT_SECONDS);
      const now = deps.now?.() ?? new Date();
      const result = analyzeHeartbeat({
        sharedDocsRoot,
        rig: opts.rig,
        firstProofSeconds,
        heartbeatSeconds,
        includeDone: !!opts.includeDone,
        now,
      });

      let nudgeRefusal: Record<string, unknown> | undefined;
      if (opts.nudge) {
        const jsonMode = Boolean(opts.json);
        const send = deps.send ?? ((session: string, text: string) => defaultSend(session, text, jsonMode));
        const nudged = await sendHeartbeatNudgesWithRefusal(result.items, send, { stopOnRefusal: true });
        result.nudgeResults = nudged.results;
        nudgeRefusal = nudged.refusal;
      }

      if (opts.json) {
        if (nudgeRefusal && printJsonRefusal(nudgeRefusal, { ...result })) return;
        console.log(JSON.stringify(result, null, 2));
        return;
      }

      if (nudgeRefusal) {
        console.error(formatHumanRefusal(nudgeRefusal, typeof nudgeRefusal["status"] === "number" ? nudgeRefusal["status"] : 403));
        printRefusalHint(nudgeRefusal);
        process.exitCode = 1;
        return;
      }

      printHumanHeartbeat(result);
    });

  return cmd;
}

export function analyzeHeartbeat(input: {
  sharedDocsRoot: string;
  rig?: string | undefined;
  firstProofSeconds?: number;
  heartbeatSeconds?: number;
  includeDone?: boolean;
  now?: Date;
}): HeartbeatResult {
  const firstProofSeconds = input.firstProofSeconds ?? DEFAULT_FIRST_PROOF_SECONDS;
  const heartbeatSeconds = input.heartbeatSeconds ?? DEFAULT_HEARTBEAT_SECONDS;
  const now = input.now ?? new Date();
  const generatedAt = now.toISOString();
  const queueFiles = discoverQueueFiles(input.sharedDocsRoot, input.rig);
  const entries = queueFiles.flatMap((file) => parseQueueFile(input.sharedDocsRoot, file));
  const items = entries
    .map((entry) => classifyQueueEntry(entry, { now, firstProofSeconds, heartbeatSeconds }))
    .filter((item): item is HeartbeatItem => item !== null)
    .filter((item) => Boolean(input.includeDone) || item.executionState !== "done")
    .sort(compareHeartbeatItems);

  return {
    generatedAt,
    sharedDocsRoot: input.sharedDocsRoot,
    rigFilter: input.rig ?? null,
    windows: { firstProofSeconds, heartbeatSeconds },
    summary: summarize(items),
    items,
  };
}

export function parseQueueFile(sharedDocsRoot: string, queueFile: string): QueueEntry[] {
  const content = fs.readFileSync(queueFile, "utf8").replace(/\r\n/g, "\n");
  const rig = deriveRigName(sharedDocsRoot, queueFile);
  const owner = deriveOwner(queueFile);
  const session = deriveSessionName(owner, rig);
  const entries: QueueEntry[] = [];
  const entryPattern = new RegExp(
    String.raw`(?:^|\n)---\nid:\s*(\S+)\n([\s\S]*?)\n---\n([\s\S]*?)(?=\n---\nid:\s*\S+\n|$)`,
    "g",
  );

  for (const match of content.matchAll(entryPattern)) {
    const id = match[1];
    if (id === undefined) {
      throw new Error(`Queue entry regex matched without an id in ${queueFile}`);
    }
    const meta = parseMetadata(match[2] ?? "");
    meta["id"] = id;
    const body = match[3] ?? "";
    const queueState = normalizeState(meta["state"] ?? "unknown");
    const title = (/^###\s+(.+)$/m.exec(body))?.[1]?.trim() ?? id;
    entries.push({
      id,
      rig,
      owner,
      session,
      title: title.slice(0, 120),
      queueState,
      queueFile,
      meta,
      body,
    });
  }

  return entries;
}

export function classifyQueueEntry(
  entry: QueueEntry,
  opts: { now: Date; firstProofSeconds: number; heartbeatSeconds: number },
): HeartbeatItem | null {
  const blockedOn = cleanNullable(entry.meta["blocked-on"]);
  if (entry.queueState === "blocked" || entry.queueState === "blocked-on") {
    return baseItem(entry, "blocked", opts.now, null, null, blockedOn);
  }
  if (entry.queueState === "deferred" || entry.queueState === "parked") {
    return baseItem(entry, "parked", opts.now, null, null, blockedOn);
  }
  if (isTerminalState(entry.queueState)) {   // the queue owns the terminal set (workspaces-xmly)
    return baseItem(entry, "done", opts.now, null, null, blockedOn);
  }
  if (entry.queueState !== "in-progress") {
    return null;
  }

  const checkoutAt = firstStateTransitionTimestamp(entry.body, "in-progress")
    ?? cleanNullable(entry.meta["ts-created"]);
  const checkoutAgeSeconds = ageSeconds(checkoutAt, opts.now);
  const lastProof = latestProof(entry.body, opts.now);

  let executionState: HeartbeatExecutionState;
  if (lastProof && lastProof.ageSeconds <= opts.heartbeatSeconds) {
    executionState = "proven-active";
  } else if (lastProof) {
    executionState = "stalled";
  } else if (checkoutAgeSeconds != null && checkoutAgeSeconds > opts.firstProofSeconds) {
    executionState = "unproven";
  } else {
    executionState = "checked-out";
  }

  return baseItem(entry, executionState, opts.now, checkoutAt, lastProof, blockedOn);
}

export async function sendHeartbeatNudges(
  items: HeartbeatItem[],
  send: (session: string, text: string) => Promise<{ ok: boolean; message: string; refusal?: Record<string, unknown> }>,
): Promise<HeartbeatNudgeResult[]> {
  return (await sendHeartbeatNudgesWithRefusal(items, send)).results;
}

async function sendHeartbeatNudgesWithRefusal(
  items: HeartbeatItem[],
  send: (session: string, text: string) => Promise<{ ok: boolean; message: string; refusal?: Record<string, unknown> }>,
  opts: { stopOnRefusal?: boolean } = {},
): Promise<{ results: HeartbeatNudgeResult[]; refusal?: Record<string, unknown> }> {
  const targets = items.filter((item): item is HeartbeatItem & { executionState: "stalled" | "unproven" } =>
    item.executionState === "stalled" || item.executionState === "unproven"
  );
  const results: HeartbeatNudgeResult[] = [];
  let refusal: Record<string, unknown> | undefined;

  for (const item of targets) {
    const proofCopy = item.executionState === "stalled" && item.lastProof
      ? `Last proof was ${formatAge(item.lastProof.ageSeconds)} ago.`
      : `No proof-of-work since checkout${item.checkoutAgeSeconds == null ? "." : ` ${formatAge(item.checkoutAgeSeconds)} ago.`}`;
    const text = [
      `[heartbeat-nudge] Your task \`${item.id}\` is ${item.executionState}. ${proofCopy}`,
      "If actively working, add a task-specific proof note to your queue item naming the artifact.",
      "If blocked, transition to blocked with reason. If pausing, transition to deferred with reason.",
    ].join(" ");
    const outcome = await send(item.session, text);
    results.push({ id: item.id, session: item.session, executionState: item.executionState, ok: outcome.ok, message: outcome.message });
    if (opts.stopOnRefusal && outcome.refusal) {
      refusal = outcome.refusal;
      break;
    }
  }

  return { results, ...(refusal ? { refusal } : {}) };
}

/** The shared-docs tree by the one rule (openrig-compat resolveSharedDocsRoot, workspaces-o9o.46; RIGX_SHARED_DOCS_ROOT is an
 *  older name inside it), when it holds a rigs folder. */
function resolveSharedDocsRoot(env: NodeJS.ProcessEnv): string | null {
  const root = sharedDocsRootByRule(env);
  return fs.existsSync(nodePath.join(root, "rigs")) ? root : null;
}

function discoverQueueFiles(sharedDocsRoot: string, rig?: string): string[] {
  const base = rig
    ? nodePath.join(sharedDocsRoot, "rigs", rig, "state")
    : nodePath.join(sharedDocsRoot, "rigs");
  const files: string[] = [];
  walk(base, files);
  return files.filter((file) => file.endsWith(".queue.md")).sort();
}

function walk(dir: string, files: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = nodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(fullPath, files);
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
}

function parseMetadata(text: string): Record<string, string> {
  const meta: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (match) {
      const key = match[1];
      const value = match[2];
      if (key === undefined || value === undefined) {
        throw new Error(`Metadata regex matched without key/value on line: ${line}`);
      }
      meta[key.toLowerCase()] = value.trim();
    }
  }
  return meta;
}

function normalizeState(state: string): string {
  return state.trim().toLowerCase().replace(/_/g, "-");
}

function firstStateTransitionTimestamp(body: string, state: string): string | null {
  const pattern = new RegExp(`(${TIMESTAMP_PATTERN})\\s*[-\u2014]\\s*${escapeRegex(state).replace("-", "[- ]")}`, "gi");
  for (const match of body.matchAll(pattern)) {
    const ts = match[1];
    if (ts === undefined) {
      throw new Error(`State transition timestamp regex matched without a capture group for state '${state}'`);
    }
    return ts.replace("~", "");
  }
  return null;
}

function latestProof(body: string, now: Date): HeartbeatProof | null {
  const proofs: { proof: HeartbeatProof; timestampMs: number }[] = [];
  for (const rawLine of body.split("\n")) {
    const line = rawLine.trim();
    if (!/\bproof\b/i.test(line)) continue;
    const timestamp = (new RegExp(`(${TIMESTAMP_PATTERN})`, "i").exec(line))?.[1]?.replace("~", "");
    if (!timestamp) continue;
    const path = extractEvidencePath(line);
    if (!path) continue;
    const parsedTimestamp = parseTimestamp(timestamp);
    if (!parsedTimestamp) continue;
    const age = Math.max(0, Math.floor((now.getTime() - parsedTimestamp.getTime()) / 1000));
    proofs.push({
      proof: { at: timestamp, ageSeconds: age, line, path },
      timestampMs: parsedTimestamp.getTime(),
    });
  }

  proofs.sort((a, b) => a.timestampMs - b.timestampMs);
  return proofs.at(-1)?.proof ?? null;
}

function extractEvidencePath(line: string): string | null {
  for (const match of line.matchAll(/`([^`]+)`/g)) {
    const candidate = match[1];
    if (candidate === undefined) {
      throw new Error(`Backtick path regex matched without a capture group on line: ${line}`);
    }
    if (looksLikePath(candidate)) return candidate;
  }

  const tokenPath = line
    .split(/\s+/)
    .map((token) => token.replace(/[),.;:]+$/g, "").replace(/^["']|["']$/g, ""))
    .find(looksLikePath);
  return tokenPath ?? null;
}

function looksLikePath(value: string): boolean {
  if (value.startsWith("/")) return value.length > 1;
  if (value.startsWith("./") || value.startsWith("../")) return true;
  if (/^[A-Za-z0-9_.-]+\.(md|txt|ts|tsx|js|jsx|json|jsonl|yaml|yml|toml|sqlite|db)$/i.test(value)) return true;
  return /[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+/.test(value);
}

function baseItem(
  entry: QueueEntry,
  executionState: HeartbeatExecutionState,
  now: Date,
  checkoutAt: string | null,
  lastProof: HeartbeatProof | null,
  blockedOn: string | null,
): HeartbeatItem {
  return {
    id: entry.id,
    rig: entry.rig,
    owner: entry.owner,
    session: entry.session,
    title: entry.title,
    queueState: entry.queueState,
    executionState,
    queueFile: entry.queueFile,
    checkoutAt,
    checkoutAgeSeconds: ageSeconds(checkoutAt, now),
    lastProof,
    blockedOn,
  };
}

function ageSeconds(ts: string | null, now: Date): number | null {
  if (!ts) return null;
  const parsed = parseTimestamp(ts);
  if (!parsed) return null;
  return Math.max(0, Math.floor((now.getTime() - parsed.getTime()) / 1000));
}

function parseTimestamp(raw: string): Date | null {
  const normalized = raw.trim().replace("~", "");
  const iso = /Z$|[+-]\d{2}:?\d{2}$/.test(normalized) ? normalized : `${normalized}Z`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

function summarize(items: HeartbeatItem[]): HeartbeatSummary {
  return {
    total: items.length,
    checkedOut: items.filter((item) => item.executionState === "checked-out").length,
    provenActive: items.filter((item) => item.executionState === "proven-active").length,
    stalled: items.filter((item) => item.executionState === "stalled").length,
    unproven: items.filter((item) => item.executionState === "unproven").length,
    blocked: items.filter((item) => item.executionState === "blocked").length,
    parked: items.filter((item) => item.executionState === "parked").length,
    done: items.filter((item) => item.executionState === "done").length,
  };
}

function compareHeartbeatItems(a: HeartbeatItem, b: HeartbeatItem): number {
  const rankA = STATE_RANK[a.executionState];
  const rankB = STATE_RANK[b.executionState];
  if (rankA !== rankB) return rankA - rankB;
  if (a.rig !== b.rig) return a.rig.localeCompare(b.rig);
  if (a.owner !== b.owner) return a.owner.localeCompare(b.owner);
  return a.id.localeCompare(b.id);
}

function deriveRigName(sharedDocsRoot: string, queueFile: string): string {
  const rel = nodePath.relative(nodePath.join(sharedDocsRoot, "rigs"), queueFile);
  return rel.split(nodePath.sep)[0] ?? "";
}

function deriveOwner(queueFile: string): string {
  const parts = queueFile.split(nodePath.sep);
  const stateIndex = parts.lastIndexOf("state");
  if (stateIndex < 0) return nodePath.basename(queueFile, ".queue.md");
  const pod = parts[stateIndex + 1];
  const memberFile = parts[stateIndex + 2];
  if (pod === undefined || memberFile === undefined) return nodePath.basename(queueFile, ".queue.md");
  const member = nodePath.basename(memberFile, ".queue.md");
  return `${pod}.${member}`;
}

function deriveSessionName(owner: string, rig: string): string {
  const [pod, member] = owner.split(".", 2);
  return pod && member ? `${pod}-${member}@${rig}` : `${owner}@${rig}`;
}

function cleanNullable(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed === "" || trimmed.toLowerCase() === "null" ? null : trimmed;
}

function readPositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function formatAge(seconds: number): string {
  if (seconds < 60) return `${String(seconds)}s`;
  if (seconds < 3_600) return `${String(Math.floor(seconds / 60))}m`;
  if (seconds < 86_400) return `${String(Math.floor(seconds / 3_600))}h${String(Math.floor((seconds % 3_600) / 60))}m`;
  return `${String(Math.floor(seconds / 86_400))}d${String(Math.floor((seconds % 86_400) / 3_600))}h`;
}

function printHumanHeartbeat(result: HeartbeatResult): void {
  const title = result.rigFilter
    ? `WORKFLOW EXECUTION HEARTBEAT - ${result.rigFilter}`
    : "WORKFLOW EXECUTION HEARTBEAT - all rigs";
  console.log(title);
  console.log(
    `items: ${String(result.summary.total)} | proven-active: ${String(result.summary.provenActive)} | checked-out: ${String(result.summary.checkedOut)} | stalled: ${String(result.summary.stalled)} | unproven: ${String(result.summary.unproven)} | blocked: ${String(result.summary.blocked)} | parked: ${String(result.summary.parked)} | done: ${String(result.summary.done)}`,
  );
  if (result.items.length === 0) {
    console.log("No workflow queue items found.");
  } else {
    console.log("");
    console.log(`${"execution".padEnd(15)} ${"queue".padEnd(12)} ${"task".padEnd(32)} ${"owner".padEnd(28)} ${"proof".padEnd(12)} age`);
    for (const item of result.items) {
      const proof = item.lastProof ? `${formatAge(item.lastProof.ageSeconds)} ago` : "-";
      const age = item.checkoutAgeSeconds == null ? "-" : formatAge(item.checkoutAgeSeconds);
      console.log(
        `${item.executionState.padEnd(15)} ${item.queueState.padEnd(12)} ${item.id.slice(0, 31).padEnd(32)} ${(item.rig + "/" + item.owner).padEnd(28)} ${proof.padEnd(12)} ${age}`,
      );
    }
  }

  if (result.nudgeResults) {
    console.log("");
    console.log(`Nudges: ${String(result.nudgeResults.length)}`);
    for (const nudge of result.nudgeResults) {
      console.log(`  ${nudge.session}: ${nudge.ok ? "sent" : "failed"} ${nudge.message}`);
    }
  }
}

function defaultSend(session: string, text: string, json = false): Promise<{ ok: boolean; message: string; refusal?: Record<string, unknown> }> {
  return new Promise((resolve) => {
    const cliEntry = fileURLToPath(new URL("../index.js", import.meta.url));
    const args = json ? [cliEntry, "send", session, text, "--json"] : [cliEntry, "send", session, text];
    execFile(process.execPath, args, { timeout: 10_000 }, (error, stdout, stderr) => {
      const refusal = parseSubprocessGuidedRefusal(stdout, stderr);
      if (refusal) {
        const rawMessage = stderr.length > 0 ? stderr : stdout.length > 0 ? stdout : error?.message !== undefined && error.message.length > 0 ? error.message : "daemon_refusal";
        resolve({ ok: false, message: rawMessage.trim(), refusal });
        return;
      }
      if (error) {
        resolve({ ok: false, message: (stderr || error.message).trim() });
      } else {
        resolve({ ok: true, message: stdout.trim() || "sent" });
      }
    });
  });
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
