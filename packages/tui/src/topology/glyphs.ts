// The founder's 4-glyph status vocabulary, with idle split off as · (workspaces-5ny), as a RENDER MAPPING over the status the daemon serves
// (workspaces-wu6q: node data `seatStatus`, daemon seat-status.ts, the one rule). Nothing here derives a status from raw fields, and a
// node with no served status reads the named state "status_unread", drawn ○ (honest-unknown, PIN-2 as a glyph, NEVER a fabricated ●).
//
//   ● working       = active
//   · idle          = idle
//   ◐ partial/%     = held, attention_required, needs_input, model_error (the amber-attention family); ctx% may overlay
//   ✕ failed        = failed, launch_blocked
//   ○ unknown       = stopped, detached, not_running, unknown, status_unread, and any status this reader does not know
//
// Edge kinds → line COLOR (founder refinement: lines, no labels):
//   delegates_to = accent(teal) · collaborates_with = ok(green) ·
//   escalates_to = warn(amber); any other served kind renders dim (honest:
//   the kind string is data — unknown kinds are not forced into a bucket).
import type { Token } from "../theme.js";
import type { GraphNodeData } from "./graph-types.js";
import { STATUS_UNREAD } from "../seat-status-name.js";

export interface StatusGlyph {
  glyph: "●" | "·" | "◐" | "○" | "✕";
  token: Token;
  /** ctx% overlay text ("63%") when the ◐ bucket has a served percentage */
  overlay: string | null;
  /** workspaces-wu6q: the status this mark draws, as the daemon served it; the named state "status_unread" when it served none */
  status: string;
}

// workspaces-wu6q: the mark of each status the daemon serves (seat-status.ts, the one rule), in this vocabulary and nowhere else. The graph
// card and the explorer row both go through it, so one status is one mark. The legacy spellings are the demo fixture's and the AgentRow's
// own words (a not-running seat reads its session status). Anything not positively known is the honest ○, never a fabricated ●.
function markOf(status: string): Pick<StatusGlyph, "glyph" | "token"> {
  switch (status) {
    case "failed":
    case "launch_blocked":
      return { glyph: "✕", token: "error" };
    case "held":
    case "attention_required":
    case "needs_input":
    case "needs-attention":
    case "model_error":
      return { glyph: "◐", token: "actAttention" };
    case "active":
      return { glyph: "●", token: "actActive" };
    case "idle":
      return { glyph: "·", token: "actIdle" };
    default:
      // stopped, detached, not_running, unknown, status_unread and anything else: no positive evidence of a state to draw
      return { glyph: "○", token: "actDetached" };
  }
}

/** The graph card's mark: the status the node route decided and the graph route serves on the node (data.seatStatus). A node that carries
 *  none reads the named state STATUS_UNREAD; no raw field is read in its place. */
export function statusGlyph(data: GraphNodeData): StatusGlyph {
  const served = data.seatStatus?.status;
  const named = typeof served === "string" && served !== "" ? served : STATUS_UNREAD;
  // not_running is a seat whose session is not running: the word is the session status served beside it (the node's `status`), as the
  // rig table reads it (hydrate.ts servedStatus), so a failed session keeps ✕ and a stopped one ○ in both places.
  const status = named === "not_running" ? (typeof data.status === "string" && data.status !== "" ? data.status : "unknown") : named;
  const mark = markOf(status);
  // the ctx% rides the ◐ marks only: a seat that needs you shows how full its context is
  const overlay = mark.glyph === "◐" && data.contextUsedPercentage != null ? `${String(Math.round(data.contextUsedPercentage))}%` : null;
  return { ...mark, overlay, status };
}

/** S19 round-4 (guard finding 4): the EXPLORER row's status glyph+role, from the SERVED AgentRow status (hydrate.toAgentRow takes it
 * verbatim from the daemon's seatStatus). The same marks as the graph card (markOf). */
export function rowStatusGlyph(agent: { status: string }): Pick<StatusGlyph, "glyph" | "token"> {
  return markOf(agent.status);
}

export function edgeToken(kind: string): Token {
  if (kind === "delegates_to") return "accent";
  if (kind === "collaborates_with") return "ok";
  if (kind === "escalates_to") return "warn";
  return "dim";
}
