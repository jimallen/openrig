// workspaces-pocg.3, workspaces-egy6.4 (F006, HEX-002): the Herdr app, as the terminal context asks of it. The domain declares the port in its own words (the
// operations a placed or opened terminal view needs, with typed answers); the hc placement adapter and the app provider use it, and the CLI-backed adapter
// (adapters/herdr-app-cli.ts) owns what the tool is called and what its verbs are. Both names stay importable from adapters/hc-placement.ts.

/** What the app shows, in the terminal context's own words: its spaces, their tabs, and the terminals in each tab with the pane that holds them.
 *  The adapter builds this from whatever the tool answered (adapters/herdr-app-cli.ts); nothing in it is the tool's answer passed through. */
export interface AppLayout {
  spaces: AppSpaceView[];
  /** How many terminal entries the app listed that the layout leaves out, because one had no terminal id or no pane (it cannot be placed or split).
   *  The placer may ignore them; a reading of where a terminal is shown may not (workspaces-rang review F1: a left-out entry may be the very terminal
   *  asked about). The real adapter always counts; a layout that does not say is no proof that nothing was left out. */
  unreadableTerminals?: number;
}
export interface AppSpaceView { id: string; name: string; tabs: AppTabView[] }
export interface AppTabView { id: string; name: string; terminals: AppTerminalView[] }
export interface AppTerminalView { terminal: string; pane: string }

/** A new tab's ids as the app answered them. A field the app left out is null: the caller decides what an incomplete answer means. */
export interface AppOpenedTab {
  space: string | null;
  tab: string | null;
  terminal: string | null;
}

/** The pane a split made, null when the app's answer named none. */
export interface AppSplitPane {
  pane: string | null;
}

export type AppSplitDirection = "right" | "down";

/** What a new terminal runs: the program and its arguments, exactly as written (no shell is added). */
export interface AppCommand {
  argv: string[];
}

/** The app, injected. The real one is the `herdr-app` program; tests never run it. */
export interface AppPort {
  /** What the app shows now. Fails when no window answers (the app is never started to find out), and when what it answered cannot be read as a layout. */
  layout(): Promise<AppLayout>;
  /** A new space holding one tab whose first terminal runs `argv`. */
  openSpace(spec: { name: string; firstTabName: string } & AppCommand): Promise<AppOpenedTab>;
  /** A new tab in `space` whose first terminal runs `argv`. */
  openTab(spec: { space: string; name: string } & AppCommand): Promise<AppOpenedTab>;
  /** Split `pane` and run `argv` in the new half. */
  splitPane(spec: { pane: string; direction: AppSplitDirection } & AppCommand): Promise<AppSplitPane>;
  /** Bring a tab to the front. */
  selectTab(tab: string): Promise<void>;
  renameSpace(space: string, name: string): Promise<void>;
  renameTab(tab: string, name: string): Promise<void>;
  /** Park a terminal: the app drops its own labels from it, the terminal keeps running. */
  parkTerminal(terminal: string): Promise<void>;
}
