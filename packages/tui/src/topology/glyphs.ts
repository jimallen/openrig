// SPIKE — the founder's 4-glyph status vocabulary, with idle split off as ·
// (workspaces-5ny), as a RENDER MAPPING over the EXISTING projection states
// (arch binding 2, R7-clean, grounded @12862302). The buckets COLLAPSE the
// richer existing states; nothing here
// invents state, and a projection with no value renders honest-unknown ○
// (PIN-2 as a glyph — NEVER a fabricated ●).
//
//   ● working       = startupStatus ready + session running, activity running
//                     (role actActive)
//   · idle          = startupStatus ready + session running, idle on evidence
//                     (role actIdle). workspaces-5ny, Jim 2026-11-20 (option A):
//                     the rig table's marks without motion, so working and idle
//                     differ without colour; before, both were ● and only the
//                     S19 MR3 colour roles told them apart
//   ◐ partial/%     = the existing amber-attention family: startupStatus/
//                     lifecycle attention_required, needs_input, heldReason
//                     (ps-projection.ts seatNeedsAttention minus `failed`,
//                     which gets its own glyph). ctx% may overlay.
//   ○ queued/unknown= the SHIPPED unknown stateGlyph (compose.ts a.idle===null
//                     → "unknown") + pending/queued/no-session — honest-unknown;
//                     and a stopped session, the table's ○ stopped (workspaces-m1gh)
//   ✕ failed        = startupStatus failed / a launch that did not complete /
//                     session failed
//
// Edge kinds → line COLOR (founder refinement: lines, no labels):
//   delegates_to = accent(teal) · collaborates_with = ok(green) ·
//   escalates_to = warn(amber); any other served kind renders dim (honest:
//   the kind string is data — unknown kinds are not forced into a bucket).
import type { Token } from "../theme.js";
import type { GraphNodeData } from "./graph-types.js";
import { identityDownranked, launchDidNotComplete } from "../seat-launch.js";

export interface StatusGlyph {
  glyph: "●" | "·" | "◐" | "○" | "✕";
  token: Token;
  /** ctx% overlay text ("63%") when the ◐ bucket has a served percentage */
  overlay: string | null;
}

export function statusGlyph(data: GraphNodeData): StatusGlyph {
  const activity = data.agentActivity?.state;
  // workspaces-f4v: a launch that did not complete is ✕ like a failed one, not ◐: it is blocked on a fix the daemon names, not
  // a seat asking a question. workspaces-k3qe: read from the recorded startup status (seat-launch.ts), as the table does.
  if (data.startupStatus === "failed" || launchDidNotComplete(data) || data.status === "failed")
    return { glyph: "✕", token: "error", overlay: null };
  // workspaces-m1gh (CoS ruling): a stopped session is not a failure. It reads the table's ○ stopped, and before a hold, as the
  // table's held rule does not let a hold win over a stopped session (hydrate.ts): one seat, one mark.
  if (data.status === "stopped") return { glyph: "○", token: "actDetached", overlay: null };
  // workspaces-k3qe: a seat whose pane the daemon cannot confirm is ◐, the table's "needs you".
  if (data.heldReason != null || activity === "needs_input" || identityDownranked(data.identityVerdict))
    return {
      glyph: "◐",
      token: "actAttention",
      overlay: data.contextUsedPercentage != null ? `${Math.round(data.contextUsedPercentage)}%` : null,
    };
  if (data.startupStatus === "ready" && data.status === "running") {
    // S19 MR3: activity picks the colour role; workspaces-5ny (Jim, 2026-11-20): and the glyph, working ● and idle ·, the
    // rig table's marks without motion
    const working = activity === "running" || data.terminalActive === true;
    if (working) return { glyph: "●", token: "actActive", overlay: null };
    // workspaces-6j1: ● idle only on evidence (a hook that says idle, or a pane observed quiet); activity the daemon does not
    // know falls through to the honest ○ below, never a fabricated idle.
    if (activity === "idle" || data.terminalActive === false) return { glyph: "·", token: "actIdle", overlay: null };
  }
  // everything else — pending, queued, detached, no session — is the honest
  // ○ bucket, rendered wherever the projection has no value (role: detached)
  return { glyph: "○", token: "actDetached", overlay: null };
}

/** S19 round-4 (guard finding 4): the EXPLORER row's status glyph+role,
 * folded from the SERVED AgentRow status vocabulary (hydrate.toAgentRow
 * derives it verbatim from the projection: failed / launch_blocked (workspaces-f4v) /
 * attention_required / needs_input / active / idle / sessionStatus-or-"unknown"; the demo fixture
 * additionally uses the legacy "needs-attention" spelling). Same honest
 * glyph vocabulary + activity roles as the topology statusGlyph (workspaces-5ny: idle ·) — anything
 * not positively known renders ○, never a fabricated ●. */
export function rowStatusGlyph(agent: { status: string }): Pick<StatusGlyph, "glyph" | "token"> {
  const s = agent.status;
  if (s === "failed" || s === "launch_blocked") return { glyph: "✕", token: "error" };
  // workspaces-0xml: held is ◐, as the graph card draws a seat with a heldReason
  if (s === "attention_required" || s === "needs_input" || s === "needs-attention" || s === "held")
    return { glyph: "◐", token: "actAttention" };
  if (s === "active") return { glyph: "●", token: "actActive" };
  if (s === "idle") return { glyph: "·", token: "actIdle" };
  return { glyph: "○", token: "actDetached" };
}

export function edgeToken(kind: string): Token {
  if (kind === "delegates_to") return "accent";
  if (kind === "collaborates_with") return "ok";
  if (kind === "escalates_to") return "warn";
  return "dim";
}
