import { remoteDaemonClientForHost } from "../host-registry-transport.js";
import { isDeepStrictEqual } from "node:util";
import { Command } from "commander";
import { readOwnHostName, resolveEffectiveHost } from "../host-selection.js";
import { execFileSync } from "node:child_process";
import { DaemonClient } from "../client.js";
import {
  asPlainRecord,
  decodeRefusalPayload,
  formatHumanRefusal,
  isDaemonResponseError,
  isDaemonServerError,
  isGuidedRedirect,
  printHumanHealthRefusal,
  printJsonRefusal,
  printRefusalHint,
  refusalHintLine,
  refusalHintLines,
  reportGuidedRedirect,
} from "../daemon-refusal.js";
import { getDaemonStatus, getDaemonUrl, reportGuidedHealthRefusal, resolveOriginSelfHostId, fetchSelfHostIdentity } from "../daemon-lifecycle.js";
import { readOpenRigEnv } from "../openrig-compat.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { loadHostRegistry, resolveHost, hostDisplayTarget, classifyHttpError, type HttpHostEntry } from "../host-registry.js";
import { runCrossHostCommand, type RunCrossHostCommandOpts } from "../cross-host-executor.js";
import { emitCrossHostError, emitCrossHostFailure } from "../cross-host-cli-helpers.js";
import { ConfigStore } from "../config-store.js";
import { compactOutputEnabled } from "../queue-receipt.js";
import { shellQuote } from "../cross-host-executor.js";
import { SEAT_LABEL } from "@openrig/daemon/hc";
import { displayHostUrl, redactHostUrlInText } from "@openrig/daemon/host-url-display";
import { hcCoreListeningSync } from "../hc-core-probe.js";

interface WhoamiCliOptions {
  nodeId?: string;
  session?: string;
  host?: string | undefined;
  allHosts?: boolean;
  hosts?: string;
  json?: boolean;
  full?: boolean;
  verbose?: boolean;
  allPeers?: boolean;
}

export interface WhoamiDeps extends StatusDeps {
  /** Cross-host hooks; mirrors PsDeps/SendDeps shape. Tests inject mocks. */
  hostRegistryLoader?: () => ReturnType<typeof loadHostRegistry>;
  crossHostRun?: (
    host: Parameters<typeof runCrossHostCommand>[0],
    argv: readonly string[],
    opts?: RunCrossHostCommandOpts,
  ) => ReturnType<typeof runCrossHostCommand>;
}

interface WhoamiIdentity {
  rigName: string;
  logicalId: string;
  attachmentType: string | null;
  podId: string | null;
  podNamespace?: string | null;
  memberId: string;
  sessionName: string | null;
  runtime: string;
}

interface WhoamiPeer {
  logicalId: string;
  sessionName: string | null;
  runtime: string;
  podNamespace?: string | null;
  /** Additive; absent from an older daemon. False means the session is registered but not running. */
  reachable?: boolean;
}

interface WhoamiEdge {
  kind: string;
  to?: { logicalId: string; sessionName: string | null };
  from?: { logicalId: string; sessionName: string | null };
}

interface WhoamiResult {
  resolvedBy: string;
  identity: WhoamiIdentity & Record<string, unknown>;
  peers: WhoamiPeer[];
  edges: { outgoing: WhoamiEdge[]; incoming: WhoamiEdge[] };
  transcript: { enabled: boolean; path: string | null; tailCommand: string | null };
  contextUsage?: {
    availability: string;
    usedPercentage?: number | null;
    remainingPercentage?: number | null;
    contextWindowSize?: number | null;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseWhoamiEdgeEndpoint(raw: unknown): { logicalId: string; sessionName: string | null } | undefined {
  if (!isRecord(raw) || typeof raw["logicalId"] !== "string") return undefined;
  const sessionName = raw["sessionName"];
  if (sessionName !== null && sessionName !== undefined && typeof sessionName !== "string") return undefined;
  return { logicalId: raw["logicalId"], sessionName: sessionName ?? null };
}

function parseWhoamiEdges(raw: unknown): WhoamiEdge[] | null {
  if (!Array.isArray(raw)) return null;
  const edges: WhoamiEdge[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item["kind"] !== "string") return null;
    const to = parseWhoamiEdgeEndpoint(item["to"]);
    const from = parseWhoamiEdgeEndpoint(item["from"]);
    edges.push({
      kind: item["kind"],
      ...(to ? { to } : {}),
      ...(from ? { from } : {}),
    });
  }
  return edges;
}

function parseWhoamiResult(raw: unknown): WhoamiResult | null {
  if (!isRecord(raw) || typeof raw["resolvedBy"] !== "string") return null;
  const idRaw = raw["identity"];
  if (!isRecord(idRaw)) return null;
  if (
    typeof idRaw["rigName"] !== "string"
    || typeof idRaw["logicalId"] !== "string"
    || typeof idRaw["memberId"] !== "string"
    || typeof idRaw["runtime"] !== "string"
  ) {
    return null;
  }
  const attachmentType = idRaw["attachmentType"];
  const podId = idRaw["podId"];
  const podNamespace = idRaw["podNamespace"];
  const sessionName = idRaw["sessionName"];
  if (attachmentType !== null && attachmentType !== undefined && typeof attachmentType !== "string") return null;
  if (podId !== null && podId !== undefined && typeof podId !== "string") return null;
  if (podNamespace !== null && podNamespace !== undefined && typeof podNamespace !== "string") return null;
  if (sessionName !== null && sessionName !== undefined && typeof sessionName !== "string") return null;
  if (!Array.isArray(raw["peers"])) return null;
  const peers: WhoamiPeer[] = [];
  for (const p of raw["peers"]) {
    if (!isRecord(p) || typeof p["logicalId"] !== "string" || typeof p["runtime"] !== "string") return null;
    const peerSession = p["sessionName"];
    if (peerSession !== null && peerSession !== undefined && typeof peerSession !== "string") return null;
    const peerPodNs = p["podNamespace"];
    if (peerPodNs !== null && peerPodNs !== undefined && typeof peerPodNs !== "string") return null;
    peers.push({
      logicalId: p["logicalId"],
      sessionName: peerSession ?? null,
      runtime: p["runtime"],
      ...(peerPodNs !== undefined ? { podNamespace: peerPodNs } : {}),
      ...(typeof p["reachable"] === "boolean" ? { reachable: p["reachable"] } : {}),
    });
  }
  const edgesRaw = raw["edges"];
  if (!isRecord(edgesRaw)) return null;
  const outgoing = parseWhoamiEdges(edgesRaw["outgoing"]);
  const incoming = parseWhoamiEdges(edgesRaw["incoming"]);
  if (!outgoing || !incoming) return null;
  const transcriptRaw = raw["transcript"];
  if (!isRecord(transcriptRaw) || typeof transcriptRaw["enabled"] !== "boolean") return null;
  const tPath = transcriptRaw["path"];
  const tTail = transcriptRaw["tailCommand"];
  if (tPath !== null && tPath !== undefined && typeof tPath !== "string") return null;
  if (tTail !== null && tTail !== undefined && typeof tTail !== "string") return null;
  let contextUsage: WhoamiResult["contextUsage"];
  if (isRecord(raw["contextUsage"])) {
    const cu = raw["contextUsage"];
    const availability = cu["availability"];
    if (typeof availability === "string") {
      contextUsage = {
        availability,
        ...(cu["usedPercentage"] === null || typeof cu["usedPercentage"] === "number" ? { usedPercentage: cu["usedPercentage"] } : {}),
        ...(cu["remainingPercentage"] === null || typeof cu["remainingPercentage"] === "number" ? { remainingPercentage: cu["remainingPercentage"] } : {}),
        ...(cu["contextWindowSize"] === null || typeof cu["contextWindowSize"] === "number" ? { contextWindowSize: cu["contextWindowSize"] } : {}),
      };
    }
  }
  return {
    resolvedBy: raw["resolvedBy"],
    identity: {
      ...idRaw,
      rigName: idRaw["rigName"],
      logicalId: idRaw["logicalId"],
      attachmentType: attachmentType ?? null,
      podId: podId ?? null,
      ...(podNamespace !== undefined ? { podNamespace } : {}),
      memberId: idRaw["memberId"],
      sessionName: sessionName ?? null,
      runtime: idRaw["runtime"],
    },
    peers,
    edges: { outgoing, incoming },
    transcript: {
      enabled: transcriptRaw["enabled"],
      path: tPath ?? null,
      tailCommand: tTail ?? null,
    },
    ...(contextUsage ? { contextUsage } : {}),
  };
}

/**
 * OPR.0.4.0.27 — project the full whoami payload to the identity-recovery
 * ALLOWLIST (not a denylist: a future payload field defaults to --full and
 * cannot silently re-bloat the every-boot path). Carries exactly the fields the
 * boot + compaction-restore recovery contract treats as ground truth.
 */
function projectCompactWhoami(data: Record<string, unknown>, bounded?: BoundedPeers): Record<string, unknown> {
  const id = (data["identity"] ?? {}) as Record<string, unknown>;
  const peers = bounded ? bounded.peers : Array.isArray(data["peers"]) ? (data["peers"] as unknown[]) : [];
  const transcript = (data["transcript"] ?? {}) as Record<string, unknown>;
  return {
    resolvedBy: data["resolvedBy"],
    ...(typeof data["seatCredentialAccepted"] === "boolean" ? { seatCredentialAccepted: data["seatCredentialAccepted"] } : {}),
    identity: {
      rigName: id["rigName"],
      nodeId: id["nodeId"],
      logicalId: id["logicalId"],
      podId: id["podId"],
      podNamespace: id["podNamespace"],
      memberId: id["memberId"],
      sessionName: id["sessionName"],
      runtime: id["runtime"],
    },
    peers: peers.map((p) => {
      const peer = (p ?? {}) as Record<string, unknown>;
      return { logicalId: peer["logicalId"], sessionName: peer["sessionName"], runtime: peer["runtime"], reachable: peer["reachable"] };
    }),
    // KEEP: openrig-user SKILL.md documents peersNote as a required recovery field.
    peersNote: bounded ? bounded.note : data["peersNote"],
    ...(bounded ? { peersOmitted: bounded.omitted } : {}),
    // edges already carry only kind + to/from {logicalId, sessionName}.
    edges: data["edges"],
    transcript: { path: transcript["path"], tailCommand: transcript["tailCommand"] },
  };
}

export interface BoundedPeers {
  peers: unknown[];
  omitted: number;
  /** The daemon's own note when every peer fits; otherwise what was left out and how to list it. */
  note: unknown;
}

/**
 * Slice 15 (OPR.0.7.0.15) P5 — with `output.compact` on, compact `--json` lists at most `bound` peers so the
 * every-boot call stays small as a rig grows. Edge peers (either direction) come first, then peers in the
 * seat's own pod, then the rest, each in the daemon's roster order. Nothing is silently missing: the note
 * says how many were left out and the exact command that lists them all, and `edges` stays complete. When
 * every peer fits, the roster and the daemon's note pass through unchanged, so a small rig pays only for
 * `peersOmitted: 0`.
 */
export function boundPeers(data: Record<string, unknown>, bound: number, allPeersCommand: string): BoundedPeers {
  const peers = Array.isArray(data["peers"]) ? (data["peers"] as (Record<string, unknown> | null)[]) : [];
  if (peers.length <= bound) return { peers, omitted: 0, note: data["peersNote"] };
  const id = (data["identity"] ?? {}) as Record<string, unknown>;
  const edges = (data["edges"] ?? {}) as { outgoing?: (WhoamiEdge | null | undefined)[]; incoming?: (WhoamiEdge | null | undefined)[] };
  const linked: Set<unknown> = new Set([
    ...(Array.isArray(edges.outgoing) ? edges.outgoing : []).map((edge) => edge?.to?.logicalId),
    ...(Array.isArray(edges.incoming) ? edges.incoming : []).map((edge) => edge?.from?.logicalId),
  ]);
  const ownPod = id["podId"] ?? null;
  const tier = (peer: Record<string, unknown> | null): number => {
    if (linked.has(peer?.["logicalId"])) return 0;
    if (ownPod !== null && peer?.["podId"] === ownPod) return 1;
    return 2;
  };
  const ordered = [0, 1, 2].flatMap((t) => peers.filter((peer) => tier(peer) === t));
  const shown = ordered.slice(0, bound);
  const omitted = peers.length - shown.length;
  const note = `peers = ${String(shown.length)} of this rig's ${String(peers.length)} (roster excluding self; edge peers first, then your pod, then roster order; `
    + `bound output.whoami_peers=${String(bound)}); ${String(omitted)} not shown; all: ${allPeersCommand}; `
    + "edges = directional relationships (always complete); use `rig ps --nodes` for node inventory including self + live state";
  return { peers: shown, omitted, note };
}

/** The bound from `output.whoami_peers`, by the config store's own resolution; the default if unreadable. */
function whoamiPeersBound(): number {
  try {
    const value = new ConfigStore().get("output.whoami_peers");
    return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : 8;
  } catch {
    return 8;
  }
}

/** Reads the labels of one hc terminal by its address (`t7`). Throws when they cannot be read. */
export type HcLabelsFn = (terminalId: string) => Record<string, string>;

/** `hc get <id> --json` in this seat's own env: hc sets `HC_SESSION`, `HC_TERMINAL_SOCKET` and `HC_TERMINAL_ID` for a
 *  seat, so the call reaches the core that holds the seat. No shell, so the id is never interpreted. */
export const defaultHcLabels: HcLabelsFn = (terminalId) => {
  // `hc get` starts a core when none runs, in this caller's env. Never let a read do that: no listener, no read (F6).
  if (!hcCoreListeningSync()) throw new Error("no hc core is listening; not starting one to read a label");
  const out = execFileSync("hc", ["get", terminalId, "--json"], { encoding: "utf-8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] });
  const labels = (JSON.parse(out) as { labels?: unknown }).labels;
  if (!labels || typeof labels !== "object" || Array.isArray(labels)) return {};
  return Object.fromEntries(Object.entries(labels).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
};

function buildPartialWhoamiResult(source: { nodeId?: string; sessionName?: string }): Record<string, unknown> {
  return {
    resolvedBy: source.nodeId ? "node_id" : "session_name",
    partial: true,
    daemonReachable: false,
    identity: {
      rigId: null,
      rigName: null,
      nodeId: source.nodeId ?? null,
      logicalId: null,
      attachmentType: null,
      podId: null,
      podNamespace: null,
      podLabel: null,
      memberId: null,
      memberLabel: null,
      sessionName: source.sessionName ?? null,
      runtime: null,
      cwd: null,
      agentRef: null,
      profile: null,
      resolvedSpecName: null,
      resolvedSpecVersion: null,
    },
    peers: [],
    edges: { outgoing: [], incoming: [] },
    transcript: { enabled: false, path: null, tailCommand: null },
  };
}

/**
 * Resolve the current session identity using the approved resolution chain:
 * 1. --node-id flag
 * 2. --session flag
 * 3. OPENRIG_NODE_ID env
 * 4. OPENRIG_SESSION_NAME env
 * 5. HC_TERMINAL_ID → the terminal's `openrig.seat` label (the seat's canonical session name)
 * 6. fail
 * A terminal with no such label (not an OpenRig seat), an hc that is missing or cannot be reached, or an id that
 * is not an address all fall through to the failure, as an unreadable tmux option did.
 */
export function resolveIdentitySource(
  opts: { nodeId?: string; session?: string },
  hcLabels: HcLabelsFn = defaultHcLabels,
): { nodeId?: string; sessionName?: string } | null {
  if (opts.nodeId) return { nodeId: opts.nodeId };
  if (opts.session) return { sessionName: opts.session };

  const envNodeId = readOpenRigEnv("OPENRIG_NODE_ID", "RIGGED_NODE_ID");
  const envSessionName = readOpenRigEnv("OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME");
  if (envNodeId) {
    return {
      nodeId: envNodeId,
      ...(envSessionName ? { sessionName: envSessionName } : {}),
    };
  }
  if (envSessionName) return { sessionName: envSessionName };

  // hc fallback — the seat's terminal address, then its seat label
  const terminalId = process.env["HC_TERMINAL_ID"]?.trim();
  if (terminalId && !terminalId.startsWith("-") && !/\s/.test(terminalId)) {
    try {
      const sessionName = hcLabels(terminalId)[SEAT_LABEL]?.trim();
      if (sessionName) return { sessionName };
    } catch {
      // hc not installed, core not reachable or terminal gone — skip
    }
  }

  return null;
}

/** Enrich an identity miss using only the client that returned it; never discover or retry another daemon. */
export async function identityRoutingHint(client: DaemonClient): Promise<string> {
  let selfHostId: string | undefined;
  try {
    const health = await client.get<{ selfHostId?: unknown } | null | undefined>("/healthz", { timeoutMs: 1_000 });
    const rawSelfHostId = health.data?.selfHostId;
    if (health.status === 200 && typeof rawSelfHostId === "string" && rawSelfHostId.trim()) {
      selfHostId = rawSelfHostId;
    }
  } catch { /* A failed identity read must not replace the original error. */ }
  let location = "";
  try {
    const url = new URL(client.baseUrl);
    url.username = ""; url.password = ""; url.search = ""; url.hash = "";
    location = ` at ${JSON.stringify(url.href)}`;
  } catch { /* Do not echo an unparseable URL that may contain credentials. */ }
  const daemon = selfHostId ? `daemon ${JSON.stringify(selfHostId)}` : "daemon (host ID unavailable)";
  return `Reached ${daemon}${location}. Seat routing may point to a different OpenRig install. `
    + "Compare OPENRIG_URL and OPENRIG_HOME in this shell with the daemon that launched this seat.";
}

function handleWhoamiGuidedRefusal(
  res: { status: number; data: unknown },
  json: boolean,
  partial?: Record<string, unknown>,
): boolean {
  if (reportGuidedRedirect(res, json, partial)) return true;
  const payload = decodeRefusalPayload(res.data);
  if (refusalHintLine(payload) === null) return false;
  if (json) {
    if (printJsonRefusal(payload, partial)) {
      if (isDaemonServerError(res)) process.exitCode = 2;
      return true;
    }
    return false;
  }
  console.error(formatHumanRefusal(payload, res.status));
  printRefusalHint(payload);
  process.exitCode = isDaemonServerError(res) ? 2 : 1;
  return true;
}

export function whoamiCommand(depsOverride?: WhoamiDeps): Command {
  const cmd = new Command("whoami").description("Show current managed identity in an OpenRig topology");
  const getDeps = (): WhoamiDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
  };

  cmd
    .option("--node-id <id>", "Resolve by node ID")
    .option("--session <name>", "Resolve by session name")
    .option("--host <id>", "Run on a remote host declared in ~/.openrig/hosts.yaml")
    .option("--all-hosts", "Fan out to all registered HTTP hosts")
    .option("--hosts <ids>", "Fan out to specific hosts (comma-separated)")
    .option("--json", "JSON output for agents (compact identity-recovery projection by default)")
    .option("--full", "Show the complete whoami payload (contextUsage, commands, runtimeContext, workspace, all sub-fields)")
    .option("--verbose", "Alias for --full")
    .option("--all-peers", "With output.compact on, list every peer in --json (today's compact output)")
    .addHelpText("after", `
By default rig whoami is COMPACT: identity (rig/pod/member/session/runtime),
peers (with sessionName for 'rig send', and reachable: false when that session is not running), edges, and the transcript path — the
boot + compaction-restore recovery essentials. Use --full / --verbose for the
complete payload (contextUsage, command examples, runtime token detail,
workspace block). The compact form omits the Context line; use 'rig context' or
'rig whoami --full' for usage.

With output.compact on, --json lists at most output.whoami_peers peers (default
8), edge peers first, then your pod; peersNote and peersOmitted say how many were
left out. --all-peers lists every one (today's compact output).`)
    .action(async (opts: WhoamiCliOptions) => {
      // OPR.0.4.6.MH1 FR-2: selected-host routing — explicit --host wins;
      // else the persisted selection feeds the SHIPPED --host path; no
      // selection = today exactly.
      opts.host = resolveEffectiveHost(opts.host);
      const deps = getDeps();
      const full = Boolean(opts.full) || Boolean(opts.verbose);

      if (opts.allHosts || opts.hosts) {
        await runFanOutWhoami(opts, deps);
        return;
      }

      if (opts.host) {
        await runCrossHostWhoami(opts.host, opts, deps);
        return;
      }

      const source = resolveIdentitySource(opts);
      if (!source) {
        console.error("Cannot determine identity. Run inside an OpenRig-managed session, or use --session or --node-id.");
        process.exitCode = 1;
        return;
      }
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (reportGuidedHealthRefusal(status, opts.json)) return;
      if (!opts.json && printHumanHealthRefusal(status)) return;
      if (status.state !== "running" || status.healthy === false) {
        const partial = buildPartialWhoamiResult(source);
        if (opts.json) {
          console.log(JSON.stringify(partial, null, 2));
          return;
        }
        const identity = partial["identity"] as Record<string, string | null>;
        console.log("daemon unreachable — topology and peer info unavailable.");
        console.log(`Node ID:    ${identity["nodeId"] ?? "—"}`);
        console.log(`Session:    ${identity["sessionName"] ?? "—"}`);
        console.log(`Resolved:   partial via ${String(partial["resolvedBy"]).replace(/_/g, " ")}`);
        return;
      }

      const client = deps.clientFactory(getDaemonUrl(status));
      const params = new URLSearchParams();
      if (source.nodeId) params.set("nodeId", source.nodeId);
      else if (source.sessionName) params.set("sessionName", source.sessionName);
      else throw new Error("Resolved identity source had neither nodeId nor sessionName.");
      const targetRepo = readOpenRigEnv("OPENRIG_TARGET_REPO", "RIGGED_TARGET_REPO");
      if (targetRepo) params.set("targetRepo", targetRepo);
      // Compact by default (the every-boot recovery call); --full opts out so
      // the daemon also skips the contextUsage/runtimeContext compute.
      if (!full) params.set("compact", "1");

      const res = await client.get<Record<string, unknown>>(`/api/whoami?${params.toString()}`);
      if (handleWhoamiGuidedRefusal(res, Boolean(opts.json))) return;
      const hint = res.status === 404 ? await identityRoutingHint(client) : undefined;

      if (opts.json) {
        if (full || isDaemonResponseError(res)) {
          // Preserve the complete payload and original error; the routing hint is additive.
          console.log(JSON.stringify(hint ? { ...res.data, hint } : res.data, null, 2));
        } else {
          // Compact default: the identity-recovery ALLOWLIST projection; with output.compact on,
          // a bounded peer list unless --all-peers asks for every one.
          const bounded = !opts.allPeers && compactOutputEnabled()
            ? boundPeers(res.data, whoamiPeersBound(), allPeersCommand(opts))
            : undefined;
          console.log(JSON.stringify(projectCompactWhoami(res.data, bounded)));
        }
        if (isDaemonResponseError(res)) process.exitCode = 1;
        return;
      }

      if (res.status === 404) {
        const error = res.data["error"] as string | undefined;
        console.error(error ?? "Session not found in any managed rig. Check: rig ps --nodes");
        if (hint) console.error(hint);
        process.exitCode = 1;
        return;
      }

      if (res.status === 409) {
        const error = res.data["error"] as string | undefined;
        console.error(error ?? "Session is ambiguous. Use --node-id instead.");
        process.exitCode = 1;
        return;
      }

      if (isDaemonResponseError(res)) {
        const error = res.data["error"] as string | undefined;
        console.error(error ?? `Whoami failed (HTTP ${String(res.status)})`);
        printRefusalHint(res.data);
        process.exitCode = 1;
        return;
      }

      // Human-readable output
      const data = parseWhoamiResult(res.data);
      if (!data) {
        console.error("Unexpected whoami response from daemon.");
        process.exitCode = 1;
        return;
      }
      const id = data.identity;
      // OPR.0.4.6.MH1 FR-4: the own-host name renders here when RENAMED;
      // unnamed (default "localhost") keeps today's output byte-identical.
      const ownHostName = readOwnHostName();
      if (ownHostName !== "localhost") {
        console.log(`Host:       ${ownHostName}`);
      }
      // Slice 14 §2c — THIS host's own identity, and where it came from. `host.name` above is a
      // DISPLAY name; the self-host id is what this daemon stamps into every outbound envelope and
      // what a remote registry must be able to resolve. They are different things, and conflating
      // them is the defect. A `generated` id means no remote can route a reply hint back here — say
      // so now, not when a cross-machine message fails.
      const selfIdentity = await fetchSelfHostIdentity(deps.lifecycleDeps, getDaemonUrl(status));
      if (selfIdentity) {
        const src = selfIdentity.selfHostIdSource;
        console.log(`Self host:  ${selfIdentity.selfHostId}${src ? ` (${src})` : ""}`);
      }
      console.log(`Rig:        ${id.rigName}`);
      console.log(`Logical ID: ${id.logicalId}`);
      console.log(`Pod:        ${(id.podNamespace ?? id.podId) ?? "—"} / ${id.memberId}`);
      console.log(`Session:    ${id.sessionName ?? "—"}`);
      if (typeof res.data["seatCredentialAccepted"] === "boolean") console.log(`Credential: ${res.data["seatCredentialAccepted"] ? "accepted" : "not accepted"}`);
      console.log(`Runtime:    ${id.runtime}`);
      console.log(`Transport:  ${id.attachmentType === "external_cli" ? "external_cli (outbound only)" : (id.attachmentType ?? "unknown")}`);
      console.log(`Resolved:   via ${data.resolvedBy.replace(/_/g, " ")}`);

      if (data.peers.length > 0) {
        console.log("");
        // OPR.99.0.6.1: name the contract on the header so peers cannot be
        // misread as the edge-subset or as host inventory. Keeps the literal
        // `Peers:` prefix (existing output greps key on it).
        console.log("Peers: (this rig's roster, excluding self — directional edges below; `rig ps --nodes` for inventory incl. self + live state)");
        for (const peer of data.peers) {
          // `reachable` is additive: an older daemon omits it, and that is not "not running".
          const note = peer.reachable === false ? "  (not running)" : "";
          console.log(`  ${peer.logicalId.padEnd(20)} ${(peer.sessionName ?? "—").padEnd(30)} ${peer.runtime}${note}`);
        }
      }

      if (data.edges.outgoing.length > 0 || data.edges.incoming.length > 0) {
        console.log("");
        console.log("Edges:");
        for (const edge of data.edges.outgoing) {
          console.log(`  → ${edge.kind}  ${edge.to?.logicalId ?? "?"}`);
        }
        for (const edge of data.edges.incoming) {
          console.log(`  ← ${edge.kind}  ${edge.from?.logicalId ?? "?"}`);
        }
      }

      if (data.transcript.enabled && data.transcript.tailCommand) {
        console.log("");
        console.log(`Transcript: ${data.transcript.path ?? "enabled"}`);
        console.log(`  ${data.transcript.tailCommand}`);
      }

      // Context usage — OPR.0.4.0.27: shown only in --full (compact omits the
      // contextUsage payload entirely; use 'rig context' or 'rig whoami --full').
      if (full) {
        const ctx = data.contextUsage;
        if (ctx && ctx.availability === "known") {
          const used = ctx.usedPercentage !== null && ctx.usedPercentage !== undefined ? String(ctx.usedPercentage) : "?";
          const rem = ctx.remainingPercentage !== null && ctx.remainingPercentage !== undefined ? String(ctx.remainingPercentage) : "?";
          const win = ctx.contextWindowSize !== null && ctx.contextWindowSize !== undefined ? String(ctx.contextWindowSize) : "unknown";
          console.log(`Context:    ${used}% used (${rem}% remaining, ${win} window)`);
        } else {
          console.log("Context:    unknown");
        }
      }
    });

  return cmd;
}

async function runCrossHostWhoami(
  hostId: string,
  opts: WhoamiCliOptions,
  deps: WhoamiDeps,
): Promise<void> {
  const loader = deps.hostRegistryLoader ?? loadHostRegistry;
  const runner = deps.crossHostRun ?? runCrossHostCommand;

  const registry = loader();
  if (!registry.ok) {
    emitCrossHostError(hostId, "registry-load-failed", registry.error, opts.json);
    return;
  }
  const resolved = resolveHost(registry.registry, hostId);
  if (!resolved.ok) {
    emitCrossHostError(hostId, "unknown-host", resolved.error, opts.json);
    return;
  }
  const host = resolved.host;

  if (host.transport === "http") {
    await runHttpWhoami(host, opts, deps);
    return;
  }

  // SSH path: reconstruct argv.
  const argv: string[] = ["rig", "whoami"];
  if (opts.nodeId !== undefined) argv.push("--node-id", opts.nodeId);
  if (opts.session !== undefined) argv.push("--session", opts.session);
  if (opts.json) argv.push("--json");
  if (opts.allPeers) argv.push("--all-peers");
  if (opts.full || opts.verbose) argv.push("--full");

  const result = await runner(host, argv);

  if (opts.json) {
    if (result.ok) {
      // Verbatim remote stdout passthrough — the remote `rig whoami --json`
      // already produced the correct JSON envelope; we do NOT double-wrap.
      if (result.stdout) process.stdout.write(withOriginPeersCommand(result.stdout, host.id, opts));
      if (result.stderr) process.stderr.write(result.stderr);
      return;
    }
    emitCrossHostFailure(host.id, hostDisplayTarget(host), result, true);
    return;
  }

  console.log(`[via host=${host.id} (${hostDisplayTarget(host)})]`);
  if (result.ok) {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    return;
  }
  emitCrossHostFailure(host.id, hostDisplayTarget(host), result, false);
}

async function runHttpWhoami(
  host: HttpHostEntry,
  opts: WhoamiCliOptions,
  deps: WhoamiDeps,
): Promise<void> {
  const { classifyHttpFailedStep: classifyStatus } = await import("../host-registry.js");
  // A4: stamp the origin triple on this remote read (fail-open to 2-part when unavailable).
  const originSelfHostId = await resolveOriginSelfHostId(deps.lifecycleDeps);
  const client = remoteDaemonClientForHost(deps.clientFactory, host, originSelfHostId);

  try {
    const infoRes = await client.get<{ installRoot?: string } | null | undefined>("/api/info");
    const infoStep = classifyStatus(infoRes.status);
    if (handleWhoamiGuidedRefusal(infoRes, Boolean(opts.json), {
      cross_host: { host: host.id },
      failedStep: infoStep === "none" ? "remote-daemon-refused" : infoStep,
    })) {
      return;
    }
    if (infoStep !== "none") {
      const message = `Remote /api/info returned HTTP ${String(infoRes.status)}`;
      emitCrossHostError(host.id, infoStep, message, opts.json);
      process.exitCode = 1;
      return;
    }

    const psRes = await client.get<{ rigId: string; name: string }[]>("/api/ps");
    const psStep = classifyStatus(psRes.status);
    if (handleWhoamiGuidedRefusal(psRes, Boolean(opts.json), {
      cross_host: { host: host.id },
      failedStep: psStep === "none" ? "remote-daemon-refused" : psStep,
    })) {
      return;
    }
    if (psStep !== "none") {
      const message = `Remote /api/ps returned HTTP ${String(psRes.status)}`;
      emitCrossHostError(host.id, psStep, message, opts.json);
      process.exitCode = 1;
      return;
    }

    const identity = {
      host: host.id,
      url: displayHostUrl(host.url),
      installRoot: infoRes.data?.installRoot ?? "unknown",
      rigs: Array.isArray(psRes.data) ? psRes.data.map((r) => ({ id: r.rigId, name: r.name })) : [],
    };

    if (opts.json) {
      console.log(JSON.stringify(identity));
    } else {
      console.log(`Host:     ${identity.host} (${hostDisplayTarget(host)})`);
      console.log(`Install:  ${identity.installRoot}`);
      console.log(`Rigs:     ${identity.rigs.length > 0 ? identity.rigs.map((r) => r.name).join(", ") : "(none)"}`);
    }
  } catch (err) {
    const failedStep = classifyHttpError(err);
    emitCrossHostError(host.id, failedStep, redactHostUrlInText((err as Error).message, host), opts.json);
    process.exitCode = 1;
  }
}

async function runFanOutWhoami(opts: WhoamiCliOptions, deps: WhoamiDeps): Promise<void> {
  const loader = deps.hostRegistryLoader ?? loadHostRegistry;
  const registry = loader();
  if (!registry.ok) {
    console.error(`Error: ${registry.error}`);
    process.exitCode = 1;
    return;
  }

  const allHosts = registry.registry.hosts;
  let targetIds: string[];
  if (opts.hosts) {
    targetIds = opts.hosts.split(",").map((s) => s.trim()).filter(Boolean);
    const unknown = targetIds.filter((id) => !allHosts.some((h) => h.id === id));
    if (unknown.length > 0) {
      console.error(`Error: unknown host ids: ${unknown.join(", ")}`);
      process.exitCode = 1;
      return;
    }
  } else {
    targetIds = allHosts.filter((h) => h.transport === "http").map((h) => h.id);
  }

  interface HostIdentityResult {
    host: string;
    ok: boolean;
    failedStep: string;
    identity?: { url: string; installRoot: string; rigs: { id: string; name: string }[] };
    error?: string;
    refusal?: unknown;
  }

  // A4: resolve the origin triple ONCE (THIS host's id, identical for every fan-out leg), then stamp
  // it on each remote client — fail-open to 2-part when the local selfHostId is unavailable.
  const originSelfHostId = await resolveOriginSelfHostId(deps.lifecycleDeps);
  const results: HostIdentityResult[] = await Promise.all(
    targetIds.map(async (id): Promise<HostIdentityResult> => {
      const host = allHosts.find((h) => h.id === id);
      if (!host) return { host: id, ok: false, failedStep: "remote-daemon-unreachable", error: `unknown host ${id}` };
      if (host.transport !== "http") {
        return { host: id, ok: false, failedStep: "remote-command-failed", error: `host ${id} uses transport ${host.transport}; whoami fan-out requires http` };
      }
      const httpHost = host;
      const client = remoteDaemonClientForHost(deps.clientFactory, httpHost, originSelfHostId);
      try {
        const { classifyHttpFailedStep: classifyStatus } = await import("../host-registry.js");
        const infoRes = await client.get<{ installRoot?: string } | null | undefined>("/api/info");
        const infoStep = classifyStatus(infoRes.status);
        const infoPayload = decodeRefusalPayload(infoRes.data);
        const infoRec = asPlainRecord(infoPayload);
        const infoErr = typeof infoRec?.["error"] === "string" && infoRec["error"].trim() !== "" ? infoRec["error"].trim() : null;
        const infoHint = refusalHintLine(infoPayload);
        if (infoStep !== "none" || isGuidedRedirect(infoRes) || infoHint !== null) {
          return {
            host: id,
            ok: false,
            failedStep: infoStep === "none" ? "remote-daemon-refused" : infoStep,
            error: `HTTP ${String(infoRes.status)}${infoErr ? ` (${infoErr})` : ""}${infoHint ? `; ${infoHint}` : ""}`,
            refusal: (isGuidedRedirect(infoRes) || infoHint !== null) ? infoPayload : undefined,
          };
        }
        const psRes = await client.get<{ rigId: string; name: string }[]>("/api/ps");
        const psStep = classifyStatus(psRes.status);
        const psPayload = decodeRefusalPayload(psRes.data);
        const psRec = asPlainRecord(psPayload);
        const psErr = typeof psRec?.["error"] === "string" && psRec["error"].trim() !== "" ? psRec["error"].trim() : null;
        const psHint = refusalHintLine(psPayload);
        if (psStep !== "none" || isGuidedRedirect(psRes) || psHint !== null) {
          return {
            host: id,
            ok: false,
            failedStep: psStep === "none" ? "remote-daemon-refused" : psStep,
            error: `HTTP ${String(psRes.status)}${psErr ? ` (${psErr})` : ""}${psHint ? `; ${psHint}` : ""}`,
            refusal: (isGuidedRedirect(psRes) || psHint !== null) ? psPayload : undefined,
          };
        }
        return {
          host: id,
          ok: true,
          failedStep: "none",
          identity: {
            url: displayHostUrl(httpHost.url),
            installRoot: infoRes.data?.installRoot ?? "unknown",
            rigs: Array.isArray(psRes.data) ? psRes.data.map((r) => ({ id: r.rigId, name: r.name })) : [],
          },
        };
      } catch (err) {
        return { host: id, ok: false, failedStep: classifyHttpError(err), error: redactHostUrlInText((err as Error).message, httpHost) };
      }
    }),
  );

  const hasFailure = results.some((r) => !r.ok);
  const publicResults = results.map((r) => ({
    host: r.host,
    ok: r.ok,
    failedStep: r.failedStep,
    ...(r.identity !== undefined ? { identity: r.identity } : {}),
    ...(r.error !== undefined ? { error: r.error } : {}),
  }));
  const firstRefusal = results.find((r) => r.refusal !== undefined)?.refusal;

  if (opts.json) {
    if (firstRefusal !== undefined && printJsonRefusal(firstRefusal, { hosts: publicResults })) {
      const seenHints: Set<string> = new Set([refusalHintLines(firstRefusal).join("\n")]);
      for (const r of results) {
        if (r.refusal === undefined) continue;
        const key = refusalHintLines(r.refusal).join("\n");
        if (!seenHints.has(key)) {
          seenHints.add(key);
          printRefusalHint(r.refusal);
        }
      }
    } else {
      console.log(JSON.stringify({ hosts: publicResults }));
    }
  } else {
    for (const r of results) {
      if (r.ok && r.identity) {
        console.log(`\n[host=${r.host}] ${r.identity.url}`);
        console.log(`  Install: ${r.identity.installRoot}`);
        console.log(`  Rigs:    ${r.identity.rigs.length > 0 ? r.identity.rigs.map((g) => g.name).join(", ") : "(none)"}`);
      } else {
        console.log(`\n[host=${r.host}] FAILED (${r.failedStep}): ${r.error ?? "unknown error"}`);
      }
    }
    const seenHints: Set<string> = new Set();
    for (const r of results) {
      if (r.refusal === undefined) continue;
      const key = refusalHintLines(r.refusal).join("\n");
      if (!seenHints.has(key)) {
        seenHints.add(key);
        printRefusalHint(r.refusal);
      }
    }
  }

  if (hasFailure) process.exitCode = 3;
}

/** The exact command that lists every peer, for the same identity this call resolved. From the origin of an SSH
 *  `--host` call it also names that host, and the identity the remote resolved when none was asked for. */
function allPeersCommand(opts: WhoamiCliOptions, origin?: { hostId: string; resolvedNodeId?: string | undefined }): string {
  const parts = ["rig", "whoami", "--json", "--all-peers"];
  if (origin) parts.push("--host", shellQuote(origin.hostId));
  if (opts.nodeId) parts.push("--node-id", shellQuote(opts.nodeId));
  else if (opts.session) parts.push("--session", shellQuote(opts.session));
  else if (origin?.resolvedNodeId) parts.push("--node-id", shellQuote(origin.resolvedNodeId));
  return parts.join(" ");
}

/**
 * Slice 15 (OPR.0.7.0.15) P5 over SSH `--host`: the remote bounds its peer list, and its note names the full-list
 * command as run there. Copied at the origin, that command would query this host instead, so here it gains the
 * host (and the identity the remote resolved, when none was asked for). Only that exact command, inside the
 * top-level `peersNote` value itself, is replaced: the note must appear once, serialized exactly as JSON.stringify
 * writes it, and the result must parse to the same object with only that note changed. Anything else (unbounded,
 * older, malformed, differently encoded or ambiguous output, or a note in another form) passes through byte for
 * byte.
 */
export function withOriginPeersCommand(stdout: string, hostId: string, opts: WhoamiCliOptions): string {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch { return stdout; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return stdout;
  const body = parsed as Record<string, unknown>;
  const note = body["peersNote"];
  if (typeof body["peersOmitted"] !== "number" || body["peersOmitted"] <= 0 || typeof note !== "string") return stdout;
  const remote = `all: ${allPeersCommand(opts)};`;
  if (note.split(remote).length !== 2) return stdout;
  const resolved = ((body["identity"] ?? {}) as Record<string, unknown>)["nodeId"];
  const origin = `all: ${allPeersCommand(opts, { hostId, resolvedNodeId: typeof resolved === "string" && resolved ? resolved : undefined })};`;
  const serialized = JSON.stringify(note);
  const hits = [...stdout.matchAll(new RegExp(`"peersNote"\\s*:\\s*${serialized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "g"))];
  const [hit] = hits;
  if (hits.length !== 1 || hit === undefined) return stdout;
  const rewrittenNote = note.replace(remote, () => origin);
  const out = stdout.slice(0, hit.index) + hit[0].replace(serialized, () => JSON.stringify(rewrittenNote)) + stdout.slice(hit.index + hit[0].length);
  try {
    return isDeepStrictEqual(JSON.parse(out), { ...body, peersNote: rewrittenNote }) ? out : stdout;
  } catch {
    return stdout;
  }
}
