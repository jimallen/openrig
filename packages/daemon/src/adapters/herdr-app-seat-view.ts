// workspaces-rang: this host's Herdr app as the seat context's AppView. It reads the app through the terminal context's AppPort (the real one is
// adapters/herdr-app-cli.ts: `herdr-app ls`, run without a shell, bounded in time and output, and never starting the app) and translates the
// layout into the seat context's words: for each terminal address, the space and tab names it shows under. Every failure (no herdr-app, no window
// open, an unreadable answer, a timeout) is UNKNOWN, never an empty view: an empty view would read every seat as unplaced. So is an answer with any
// terminal entry the layout left out (no terminal id or no pane), and a layout that does not say how many it left out: the entry left out may be the
// very seat asked about, and reading it as "not shown" would call a shown seat unplaced (review F1). The placer keeps leaving such entries out.
//
// Only this host's terminals are joined. The app lists a terminal of another machine under `<machine>/<address>` (agents rig-here `hc_name`, measured
// there: `hc get sparky/s-<digest>` answers address `sparky/t2f`, the form `herdr-app ls` lists), while this host's core gives bare addresses, so a
// terminal another machine shows in a space of the same name never matches one of this host's seats.
import type { AppPort } from "../domain/terminal/herdr-app-port.js";
import type { AppView, AppViewReading, ShownAt } from "../domain/seat-placement/seat-placement.js";

export function herdrAppSeatView(app: AppPort): AppView {
  return {
    async read(): Promise<AppViewReading> {
      let layout;
      try {
        layout = await app.layout();
      } catch (err) {
        return { kind: "unknown", reason: err instanceof Error ? err.message : String(err) };
      }
      const left = layout.unreadableTerminals;
      if (left === undefined) return { kind: "unknown", reason: "the app's layout does not say whether it left out a terminal entry" };
      if (left > 0) return { kind: "unknown", reason: `herdr-app ls listed ${String(left)} terminal ${left === 1 ? "entry" : "entries"} without a terminal id or a pane` };
      const shown: Map<string, ShownAt[]> = new Map();
      for (const space of layout.spaces) {
        for (const tab of space.tabs) {
          for (const t of tab.terminals) {
            const places = shown.get(t.terminal) ?? [];
            places.push({ space: space.name, tab: tab.name });
            shown.set(t.terminal, places);
          }
        }
      }
      return { kind: "read", shown };
    },
  };
}
