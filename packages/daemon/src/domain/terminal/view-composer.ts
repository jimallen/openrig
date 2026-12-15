// OPR.0.4.6.02 C2 — the PURE view composer.
//
// Turns a resolved list of view members into a provider-neutral `ComposedView`
// (`{ opened, absent, degraded, pages }`, BR-6 honest-partial). All of the
// partition rules live here, in one testable pure function, so no provider
// re-implements them:
//
//   local live       → a pane showing the seat's terminal on this machine
//   view-only / cross-rig (read-only)
//                    → the same pane, read-only (an observer: it never types)
//   ssh host         → a pane showing the seat's terminal on that machine: the
//                      host id names the terminal's machine (design section 13)
//   http host        → NO pane; honest-degrade { seat, host, reason }
//   dead / no terminal → absent[] (named, never silently dropped)
//
// The pane's command line is the terminal's own grammar: the composer passes the decided facts
// (machine, session, read-only) to the injected ViewPaneCommands port and keeps what it answers
// (workspaces-19wdz, F521; the hc grammar is adapters/hc-view-pane-commands.ts).
//
// The composer takes members that already carry a STRUCTURED `host` field (a
// host id, never a `member@rig@host` string — MH BR-1). Host classification
// (ssh vs http vs unknown) is resolved through the operator's read-only hosts
// registry via the injected `resolveHost`.

import type { HostEntry } from "../hosts/ports.js";
import type { ViewPaneCommands } from "./view-pane-commands.js";
import type {
  AbsentSeat,
  ComposedPane,
  ComposedView,
  DegradedSeat,
} from "./terminal-provider.js";

/**
 * Default panes per grid page (3×3), used when a provider declares no page size
 * of its own. Herdr declares 16 (4×4). Overflow spills to the next
 * provider tab/page. A future per-rig `terminal.tiles_per_page` config key is the
 * natural seam for a layout choice; no config key ships here.
 */
export const PANES_PER_PAGE = 9;

/**
 * One resolved member of a view, ready to compose. `alive` and `readOnly` are
 * decided upstream (liveness probe + cross-rig/saved-read-only policy); the
 * composer only routes on them. `host` is a structured host id or null (local).
 */
export interface ViewMemberInput {
  /** Canonical session name of the seat. */
  seat: string;
  /** Runtime recorded for a live seat; absent for saved members without inventory data. */
  runtime?: string | null;
  /** Pane label — `<agent> · <slice>` (AC-7). */
  label: string;
  /**
   * The seat's session name as the host knows it (the canonical name; `deriveViewMembers` and `savedMemberToInput` fill it so,
   * and `hasSession` asks about it); null if the seat has none. It is NOT the terminal's own name for it: the attach line
   * the port writes maps it (hc refuses a canonical name such as `verify-qa@eztrack` as a terminal name).
   * The field keeps its tmux-era name until the callers that fill it are renamed with it.
   */
  tmuxSession: string | null;
  /** Structured host id when remote; null for a local seat. */
  host: string | null;
  /** View-only / cross-rig membership → read-only attach. */
  readOnly: boolean;
  /** Local liveness (has-session). Ignored for remote members (reachability is an ssh concern). */
  alive: boolean;
}

/** The composer's only side-channel: read-only host resolution from the registry. */
export interface ComposeContext {
  /** Resolve a host id to its registry entry, or null if the id is unknown. */
  resolveHost(id: string): HostEntry | null;
  /** Panes per page for the target provider; defaults to PANES_PER_PAGE. */
  panesPerPage?: number | undefined;
  /**
   * Absolute path of the terminal program the daemon resolves, so a provider started with a narrower
   * PATH can still run the attach (#707). Opaque here: handed to the port's attach for every pane.
   */
  localHc?: string | undefined;
  /** The terminal's own command lines (workspaces-19wdz, F521). */
  paneCommands: Pick<ViewPaneCommands, "attach">;
}

/** Chunk panes into fixed-size grid pages (one provider tab per page). */
export function chunkPanes(
  panes: ComposedPane[],
  perPage: number = PANES_PER_PAGE,
): ComposedPane[][] {
  if (perPage < 1) throw new Error(`chunkPanes: perPage must be >= 1 (got ${String(perPage)})`);
  const pages: ComposedPane[][] = [];
  for (let i = 0; i < panes.length; i += perPage) {
    pages.push(panes.slice(i, i + perPage));
  }
  return pages;
}

/**
 * Compose a resolved member list into a provider-neutral view. Pure: same
 * inputs → byte-identical output. Member order is preserved into `opened`
 * (and therefore into page assignment), so paging is deterministic.
 */
export function composeView(
  id: string,
  members: ViewMemberInput[],
  ctx: ComposeContext,
): ComposedView {
  const opened: ComposedPane[] = [];
  const absent: AbsentSeat[] = [];
  const degraded: DegradedSeat[] = [];

  for (const m of members) {
    const attach = (machine: string | null, session: string): string =>
      ctx.paneCommands.attach({ machine, session, readOnly: m.readOnly }, ctx.localHc);

    if (m.host !== null) {
      // Remote member: classify by the registry entry's transport.
      const host = ctx.resolveHost(m.host);
      if (!host) {
        // Unknown host id is a config gap, not a live seat — degrade named,
        // never a silent omission.
        degraded.push({
          seat: m.seat,
          host: m.host,
          reason: `host ${m.host} is not in the hosts registry`,
        });
        continue;
      }
      if (host.transport === "http") {
        // http hosts speak daemon REST, not interactive ssh panes — the tile
        // surface needs ssh. Honest-degrade, R1(a).
        degraded.push({
          seat: m.seat,
          host: m.host,
          reason: `host ${m.host} is http-registered; tiles need ssh`,
        });
        continue;
      }
      // ssh host: a seat with no recorded terminal cannot be attached.
      if (!m.tmuxSession) {
        absent.push({
          seat: m.seat,
          host: m.host,
          reason: "no hc terminal recorded for this seat",
        });
        continue;
      }
      // The host id is the terminal's machine name; that mapping is not read from the
      // terminal's machine list yet (unverified for any registry whose ids differ).
      opened.push({
        seat: m.seat,
        ...(m.runtime ? { runtime: m.runtime } : {}),
        label: m.label,
        paneCommand: attach(m.host, m.tmuxSession),
        readOnly: m.readOnly,
      });
      continue;
    }

    // Local member.
    if (!m.tmuxSession) {
      absent.push({
        seat: m.seat,
        host: null,
        reason: "no hc terminal recorded for this seat",
      });
      continue;
    }
    if (!m.alive) {
      absent.push({
        seat: m.seat,
        host: null,
        reason: `hc terminal ${m.tmuxSession} is not alive`,
      });
      continue;
    }
    opened.push({
      seat: m.seat,
      ...(m.runtime ? { runtime: m.runtime } : {}),
      label: m.label,
      paneCommand: attach(null, m.tmuxSession),
      readOnly: m.readOnly,
    });
  }

  return { id, opened, absent, degraded, pages: chunkPanes(opened, ctx.panesPerPage ?? PANES_PER_PAGE) };
}
