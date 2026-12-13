import { dirname, join, resolve } from "node:path";

export const CREDENTIAL_TRANSPORT_SCRIPT = "credential-transport.mjs";

// Single source of truth for whether the OpenRig-managed Claude activity-relay hooks can be
// DELIVERED, and which events to inject. Consumed by BOTH the ClaudeCodeAdapter reconcile (to
// gate enable) AND rigspec-preflight (to warn) — one validation + one manifest parser, so the
// two seams cannot drift. The event COMMANDS are constructed by the adapter (absolute, shell-
// quoted); this module also owns the instance-scoped relay destination.

/** Instance-owned copy: independent of project cleanup and installed package replacement. */
export const CLAUDE_ACTIVITY_RELAY_RELATIVE_PATH = "state/claude-activity-hooks/activity-relay.cjs";

export function claudeActivityRelayPath(openrigHome: string): string {
  return resolve(openrigHome, CLAUDE_ACTIVITY_RELAY_RELATIVE_PATH);
}

/** The `type` of the shipped runtime_resource that selects managed Claude activity hooks. */
export const CLAUDE_ACTIVITY_HOOKS_RESOURCE_TYPE = "claude_activity_hooks";

/** Whether a selected runtime resource is the managed Claude activity hook. */
export function isClaudeActivityHooksResource(type: unknown): boolean {
  return type === CLAUDE_ACTIVITY_HOOKS_RESOURCE_TYPE;
}

/** Minimal read surface (satisfied by both the adapter fs ops and the preflight fs ops). */
export interface ActivityHookFsRead {
  exists(path: string): boolean;
  readFile(path: string): string;
}

/** The managed hook scripts the adapter delivers into the instance state directory, side by side (question-wait.cjs requires the relay). */
export const CLAUDE_MANAGED_HOOK_SCRIPTS = ["activity-relay.cjs", "question-wait.cjs"] as const;
export type ClaudeManagedHookScript = (typeof CLAUDE_MANAGED_HOOK_SCRIPTS)[number];

/** Where a managed hook script is delivered: next to the relay. */
export function claudeManagedHookPath(script: ClaudeManagedHookScript, openrigHome: string): string {
  return resolve(dirname(claudeActivityRelayPath(openrigHome)), script);
}

export interface ActivityRelayEvent {
  event: string;
  /** Which managed script this entry runs. Absent: the relay. */
  script?: ClaudeManagedHookScript;
  /** The hook group's tool matcher (OF-278: question-wait runs for AskUserQuestion only; workspaces-o9o.37: the relay is unscoped). Absent: unscoped. */
  matcher?: string;
  timeout?: number | undefined;
  /** Claude Code's documented `async: true`: the hook "runs in the background without blocking". Set for events that
   *  fire on every tool call (PostToolUse), where a blocking relay (~135 ms per run, measured) would slow each call. */
  async?: boolean;
}

export interface ActivityHookDelivery {
  /** The relay asset source is present. */
  relaySourceOk: boolean;
  /** Relay events derived from the canonical claude.json manifest (compaction excluded). */
  events: ActivityRelayEvent[];
  /** Enable is deliverable: relay source present AND >= 1 relay event derived. */
  deliverable: boolean;
}

/**
 * Validate the delivery inputs: the relay source is present AND the canonical manifest yields
 * a nonempty relay event set. This is the ONE gate — both the adapter (before any strip/copy/
 * write) and preflight (to warn) call it with the same asset-path inputs.
 */
export function validateClaudeActivityHookDelivery(
  fs: ActivityHookFsRead,
  relayPath: string | null | undefined,
  manifestPath: string | null | undefined,
): ActivityHookDelivery {
  const relaySourceOk = !!relayPath && fs.exists(relayPath) && fs.exists(join(dirname(relayPath), CREDENTIAL_TRANSPORT_SCRIPT));
  const events = deriveRelayEvents(fs, manifestPath);
  return { relaySourceOk, events, deliverable: relaySourceOk && events.length > 0 };
}

/**
 * Relay event vocabulary DERIVED from the canonical claude.json manifest: the events whose
 * group invokes activity-relay.cjs (compaction/bridge groups excluded), with each event's
 * declared timeout. Empty when the manifest is absent / unreadable / non-object / has no
 * relay-backed events.
 */
export function deriveRelayEvents(fs: ActivityHookFsRead, manifestPath: string | null | undefined): ActivityRelayEvent[] {
  if (!manifestPath || !fs.exists(manifestPath)) return [];
  let manifest: unknown;
  try { manifest = JSON.parse(fs.readFile(manifestPath)); } catch { return []; }
  const hooks = isPlainObject(manifest) && isPlainObject(manifest["hooks"]) ? (manifest["hooks"]) : {};
  const out: ActivityRelayEvent[] = [];
  const seen: Set<string> = new Set();
  for (const [event, groups] of Object.entries(hooks)) {
    if (seen.has(event) || !Array.isArray(groups)) continue;
    for (const group of groups as unknown[]) {
      if (!isPlainObject(group) || !Array.isArray(group["hooks"])) continue;
      const relay = (group["hooks"] as unknown[]).find((h) => {
        const c = isPlainObject(h) && typeof h["command"] === "string" ? (h["command"]) : "";
        return c.includes("activity-relay.cjs");
      });
      if (relay) {
        const t = isPlainObject(relay) ? relay["timeout"] : undefined;
        const background = isPlainObject(relay) && relay["async"] === true;
        const matcher = typeof group["matcher"] === "string" && group["matcher"] !== "" ? group["matcher"] : undefined;
        out.push({ event, ...(matcher ? { matcher } : {}), timeout: typeof t === "number" ? t : undefined, ...(background ? { async: true } : {}) });
        // OF-278: the managed companion (question-wait.cjs) is delivered with ITS OWN group's matcher, whichever group of this event holds
        // it. workspaces-o9o.37: the relay runs unscoped (every tool's PermissionRequest names its tool), while question-wait, the one script
        // that answers a prompt (`allow`), stays on AskUserQuestion's group: an unscoped matcher must never reach it.
        for (const companionGroup of groups as unknown[]) {
          if (!isPlainObject(companionGroup) || !Array.isArray(companionGroup["hooks"])) continue;
          const companion = (companionGroup["hooks"] as unknown[]).find((h) => {
            const c = isPlainObject(h) && typeof h["command"] === "string" ? (h["command"]) : "";
            return c.includes("question-wait.cjs");
          });
          if (!companion) continue;
          const ct = isPlainObject(companion) ? companion["timeout"] : undefined;
          const cm = typeof companionGroup["matcher"] === "string" && companionGroup["matcher"] !== "" ? companionGroup["matcher"] : undefined;
          out.push({ event, script: "question-wait.cjs", ...(cm ? { matcher: cm } : {}), timeout: typeof ct === "number" ? ct : undefined });
        }
        seen.add(event);
        break;
      }
    }
  }
  return out;
}

/** The event names whose relay entry a seat's settings must carry: the relay's own entries, once each (a companion script of the same event is not
 *  a second relay). The restore check asks for exactly these. */
export function relayEventNames(fs: ActivityHookFsRead, manifestPath: string | null | undefined): string[] {
  return [...new Set(deriveRelayEvents(fs, manifestPath).filter((e) => (e.script ?? "activity-relay.cjs") === "activity-relay.cjs").map((e) => e.event))];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
