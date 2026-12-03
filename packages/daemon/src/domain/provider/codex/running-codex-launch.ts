// workspaces-pocg.3: what a running Codex was launched with. The restart-in-place service reads it from the live process; the Codex runtime adapter takes it to
// keep a relaunch on the same settings. A plain record: it lives in the domain, and the adapter re-exports it.

/** What a running Codex was launched with that a launch would otherwise decide by probing (the network
 *  reader, the --no-daemon support probe) or by preparing directories (add-dirs). A relaunch that must keep the
 *  running Codex's effective settings takes these from its argv instead. */
export interface RunningCodexLaunch {
  networkOverride: boolean;
  daemonOptOut: boolean;
  addDirs: string[];
  /** workspaces-kox5: how the running seat reaches its Codex. "socket": a remote TUI on the seat's own app-server, started by
   *  OpenRig's wrapper; the relaunch goes through the wrapper again, whatever `transport.codex_socket` says now. Absent: paste. */
  transport?: "paste" | "socket";
}
