// workspaces-pocg.3, hexagonal burn-down: the host the daemon runs on, as the domain asks about it. Before this the domain imported node:os (19 files)
// and read the terminal adapter for which kind of terminal host it is (hostKind, 9 uses). The domain declares the one port; the node adapter
// (src/adapters/node-host-environment.ts) implements it, and the composition root (startup.ts) hands it in.

/** Which terminal host the daemon's seats live in: tmux, or hc (an hc seat is its terminal's own program). */
export type HostKind = "tmux" | "hc";

export interface HostEnvironment {
  /** The user's home as the process environment names it ($HOME; the platform's answer when it is unset). */
  homeDir(): string;
  /** The home the account database records for the user running the daemon. Not $HOME: a scratch daemon is typically started with HOME
   *  pointing at its scratch directory, and a policy about the real account must not follow it (codex-config-write-policy). */
  accountHomeDir(): string;
  /** The OpenRig home this daemon runs on: OPENRIG_HOME, else the legacy RIGGED_HOME, else `<home>/.openrig`. One rule, read once where the daemon is
   *  composed (workspaces-egy6.13); the domain asks the host and never reads the process environment for it. */
  openrigHome(): string;
  /** The path of a file or folder this daemon keeps under its OpenRig home (`name` is relative to it; "" is the home itself). When the home does not hold it
   *  but the legacy `~/.rigged` home does, the legacy path (the state an older install left); otherwise the path under the home. Read at each call, so a moved
   *  home is followed (workspaces-egy6.1.1 slice 2c). */
  statePath(name: string): string;
  /** The shared-docs rigs folder: OPENRIG_SHARED_DOCS_ROOT when set, else `<OpenRig home>/shared-docs`, then `rigs` in it. Where a recorded spec source may sit
   *  (exactly `<name>/rig.yaml`) and where review artifacts are looked for. Read at each call, so a moved home or override is followed
   *  (workspaces-egy6.1.1 slice 2d). */
  sharedDocsRigsRoot(): string;
  /** The directory for temporary files. */
  tempDir(): string;
  /** The kind of terminal host this daemon's seats run in. */
  hostKind(): HostKind;
  /** The process environment as the host names it, read at each call. What an authored `$VAR` in a seat's cwd means is this environment's answer
   *  (workspaces-ilu0); the domain asks for it here and never reads the process environment itself. */
  environment(): HostEnvVars;
  /** workspaces-43k2.69: the variables that tie a process to the terminal client the daemon was started from. A child the daemon runs outside any
   *  seat (an auth status read, say) is started without them. Which names they are is the terminal adapter's to say. */
  terminalClientVariables(): readonly string[];
}

/** Environment variables by name; an unset variable is absent or undefined. */
export type HostEnvVars = Readonly<Record<string, string | undefined>>;

/** Host OS platform identifier as the domain distinguishes it (`darwin`, `linux`, `win32`, or another OS name). */
export type HostPlatform = "darwin" | "linux" | "win32" | (string & {});

/** POSIX signal name reported when a child process terminates by signal (e.g. `"SIGTERM"`, `"SIGKILL"`). */
export type ProcessSignal = `SIG${string}`;
