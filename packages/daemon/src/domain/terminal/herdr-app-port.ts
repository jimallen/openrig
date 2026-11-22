// workspaces-pocg.3: the Herdr app, as the domain asks of it (what `herdr-app ls` answers and the commands `herdr-app do` takes). The domain declares the port; the hc
// placement adapter and the app provider use it, and the real CLI-backed one is wired at startup. Both names stay importable from adapters/hc-placement.ts.

/** What `herdr-app ls` answers (rig-here reads exactly these fields; herdr-app 0.1.10). */
export interface AppLs {
  spaces: { id: string; name: string; tabs: { id: string; name: string; terminals: { terminal: string; pane: string }[] }[] }[];
}

/** The app, injected. The real one is `herdr-app do <command> <json>` and `herdr-app ls`; tests never run it. */
export interface AppPort {
  ls(): Promise<AppLs>;
  do(command: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

