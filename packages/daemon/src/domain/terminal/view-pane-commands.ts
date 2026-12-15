// workspaces-19wdz (43k2 G20, F521): what a view pane runs, asked of the terminal in the terminal context's own words.
//
// The composer decides which seats open, on which machine, and read-only or not; the page grid and the app provider decide
// where each pane goes. None of them writes the terminal backend's command lines: how a seat's terminal is shown (`hc attach`
// and its options), how a shell line becomes an argv, and the app's agent hint are the adapter's grammar
// (adapters/hc-view-pane-commands.ts), handed in at the composition root.

import type { ComposedPane } from "./terminal-provider.js";

/** The decided facts of one opened pane: the machine its seat runs on (null: this one), the seat's session, and whether the
 *  person may type into it. */
export interface ViewPaneTarget {
  readonly machine: string | null;
  readonly session: string;
  readonly readOnly: boolean;
}

export interface ViewPaneCommands {
  /** The shell line that shows the target's terminal in a pane. `program` is the terminal program the daemon itself resolved,
   *  opaque here; absent, the adapter names its own default. */
  attach(target: ViewPaneTarget, program?: string): string;
  /** The argv a pane runs to execute a composed pane's shell line. `agentHint` asks the adapter to tell the app which agent
   *  vendor runs in it, when the pane's runtime names one. */
  run(pane: ComposedPane, opts?: { agentHint?: boolean }): string[];
  /** The argv of an inert blank pane that pads a grid page. */
  blank(): string[];
}
