// workspaces-rang (Jim, 2026-11-30): "the most important thing is I want to be able to see all the seats in the proper tabs"; "we can assume every host
// has the application"; the view that must show every seat is each host's OWN app. Bounded context: rig topology (seats). The Herdr app and the
// terminal core belong to the terminal context; this context learns what they show only through the two outbound ports below, and the translation
// from the app's and the core's own records lives in each adapter (the anti-corruption boundary). Pure: no I/O, no framework, no adapter import.
//
// Ubiquitous language:
//   - a seat's TERMINAL is the terminal this host's core runs it in, known here only by its ADDRESS (as the app lists it);
//   - the app SHOWS a terminal in a TAB of a SPACE, both by the names the app displays;
//   - a seat's RIG SPACE is the space named `rig:<rig>` (rigSpaceName), the space the rig's seats are laid out in;
//   - a seat is PLACED when this host's app shows its terminal in a tab of its rig space;
//   - a seat is UNPLACED when this host's app answered and does not show its terminal in its rig space (it may show it elsewhere: `shownIn`);
//   - a seat's placement is UNKNOWN when the app could not be read (not installed, no window open, an unreadable answer), when the core could not
//     say which terminal is the seat's, or when the core runs no terminal for it. Invariant (fail closed, never destructive): UNKNOWN is never read
//     as unplaced. Only "an app is open and does not show the seat" is unplaced, since an unplaced seat prompts the CoS (Jim, 2026-11-30).
import type { LogicalId } from "../logical-id.js";

/** The seat asked about. `sessionName` is the canonical `<pod>-<member>@<rig>` name; `logicalId` is `<pod>.<member>`. */
export interface PlacementSeat {
  readonly rigName: string;
  readonly logicalId: LogicalId;
  readonly sessionName: string;
}

/** Where the app shows a terminal: the names of its space and its tab, as the app displays them. */
export interface ShownAt {
  readonly space: string;
  readonly tab: string;
}

/** The app's view: for every terminal address it shows, each place it shows it; or that it could not be read, with the reason. */
export type AppViewReading =
  | { readonly kind: "read"; readonly shown: ReadonlyMap<string, readonly ShownAt[]> }
  | { readonly kind: "unknown"; readonly reason: string };

/** Outbound port: what this host's Herdr app shows. An adapter answers `unknown` rather than throwing, but a throw is read as `unknown` too. */
export interface AppView {
  read(): Promise<AppViewReading>;
}

/** Which terminal address is each seat's: a seat missing from `addressOf` has no terminal in the core; or the core could not be read. */
export type SeatTerminalsReading =
  | { readonly kind: "read"; readonly addressOf: ReadonlyMap<string, string> }
  | { readonly kind: "unknown"; readonly reason: string };

/** Outbound port: the core's terminals for the given seats, keyed by the seat's canonical session name. Same fail-closed rule as AppView. */
export interface SeatTerminals {
  addresses(seats: readonly PlacementSeat[]): Promise<SeatTerminalsReading>;
}

export type SeatPlacementState =
  | { readonly state: "placed"; readonly space: string; readonly tab: string }
  | { readonly state: "unplaced"; readonly shownIn: ShownAt | null }
  | { readonly state: "unknown"; readonly reason: string };

/** The name of a rig's space: `rig:<rig>`, the name the placer gives it (agents rig-here `workspace_label`; adapters/hc-placement.ts `rigSpaceId`). */
export function rigSpaceName(rigName: string): string {
  return `rig:${rigName}`;
}

/** What a seat with no terminal in the core reads as. */
export const NO_SEAT_TERMINAL = "this host's terminal core runs no terminal for this seat";

/**
 * One seat's placement, given what the app shows and which terminal is the seat's. Placed when the app shows the seat's terminal in a tab of its rig
 * space (the first such place); unplaced when the app shows it only elsewhere (the first such place is `shownIn`) or not at all; UNKNOWN when
 * either reading is unknown or the core has no terminal for the seat.
 */
export function placementOf(seat: PlacementSeat, view: AppViewReading, terminals: SeatTerminalsReading): SeatPlacementState {
  if (view.kind === "unknown") return { state: "unknown", reason: `the app: ${view.reason}` };
  if (terminals.kind === "unknown") return { state: "unknown", reason: `the terminal core: ${terminals.reason}` };
  const address = terminals.addressOf.get(seat.sessionName);
  if (address === undefined) return { state: "unknown", reason: NO_SEAT_TERMINAL };
  const places = view.shown.get(address) ?? [];
  const home = rigSpaceName(seat.rigName);
  const placed = places.find((p) => p.space === home);
  if (placed) return { state: "placed", space: placed.space, tab: placed.tab };
  return { state: "unplaced", shownIn: places[0] ?? null };
}

/** One seat's row in the report: who, and its placement. */
export interface SeatPlacementRow {
  readonly seat: PlacementSeat;
  readonly placement: SeatPlacementState;
}

/** Inbound port the routes read: every live seat (or one rig's) with its placement. */
export interface SeatPlacementReader {
  read(rigName?: string): Promise<SeatPlacementRow[]>;
}

async function readOrUnknown<T extends { kind: string }>(read: () => Promise<T>): Promise<T | { kind: "unknown"; reason: string }> {
  try {
    return await read();
  } catch (err) {
    return { kind: "unknown", reason: err instanceof Error ? err.message : String(err) };
  }
}

/** The reader over three outbound needs: the live seats, the app's view and the core's terminals. Each read asks the app and the core once, for all
 *  the seats it reports, so every row of one report is measured against the same view. */
export function seatPlacementReader(deps: { seats(): readonly PlacementSeat[]; app: AppView; terminals: SeatTerminals }): SeatPlacementReader {
  return {
    async read(rigName) {
      const seats = deps.seats().filter((s) => rigName === undefined || s.rigName === rigName);
      if (seats.length === 0) return [];
      const view = await readOrUnknown(() => deps.app.read());
      const terminals = await readOrUnknown(() => deps.terminals.addresses(seats));
      return seats.map((seat) => ({ seat, placement: placementOf(seat, view, terminals) }));
    },
  };
}
