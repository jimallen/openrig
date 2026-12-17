import { PARENT_SESSION_ENV_KEYS, withoutParentSessionEnv } from "../domain/parent-session-env.js";
import { REMOTE_CONTROL_ENV_NAMES, remoteControlClearedWarnings, remoteControlEnvWarnings, type SeatLaunchHints } from "./hc-remote-control-env.js";
import type { RespawnCredentialIssuer } from "../domain/seat-identity/respawn-credential-issuer.js";
import { SEAT_CREDENTIAL_ENV } from "../domain/seat-identity/seat-credential.js";
import { nodeId } from "../domain/node-id.js";

/** Label holding a seat's canonical name; hc's own name cannot hold it (`verify-qa@eztrack` is refused). */
export const SEAT_LABEL = "openrig.seat";

export { hcTerminalName } from "../domain/terminal/hc-terminal-name.js";
import { hcTerminalName } from "../domain/terminal/hc-terminal-name.js";

/** A terminal that is a seat's: it carries the seat label and the name that seat's terminal has, so a label alone is not enough
 *  (and, workspaces-oqvx verify-qa F1, neither is a name alone). */
export function isSeatTerminal(terminal: { name?: string | null; labels: Record<string, string> }): boolean {
  const seat = terminal.labels[SEAT_LABEL];
  return !!seat && terminal.name === hcTerminalName(seat);
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Set by a host the daemon may sit inside; hc sets its own for the seat. */
const HOST_ENV_KEYS = ["TMUX", "TMUX_PANE"];

/** The daemon's own operator credentials, read from its env: the Slack gateway reads the two bot tokens through resolveSecret.
 *  The two bearer variables are read by nothing since workspaces-06u5 (no tokens), but an environment set up before it may still
 *  hold them, and a seat has no use for any of the four. Never inherited from the daemon
 *  and always unset in the launch wrapper, so a seat lacks them even on a core that holds them. A core the daemon starts never
 *  holds them (startCoreWithCli). A core started any other way (the app, a person's shell, a first `hc` call) has the env it was
 *  started with, and a plain `hc run` on it inherits that: the wrapper covers only the daemon's own launches. A seat that must
 *  hold one states it in its own env. Provider keys are not here: they keep the allowlisted channel. */
export const OPERATOR_SECRET_ENV_NAMES: readonly string[] = [
  "OPENRIG_AUTH_BEARER_TOKEN", "OPENRIG_TERMINAL_BEARER_TOKEN", "SLACK_BOT_TOKEN", "SLACK_APP_TOKEN",
];

export interface SeatEnvironment {
  /** Sent in `terminal.run.env`, which merges over the core's env: values cross the socket, never an argv. */
  env: Record<string, string>;
  /** Names the launch wrapper removes: the API cannot unset a core variable, and the core's env is not the daemon's. */
  unset: string[];
  /** Launch warnings, names only: what the seat's own env keeps that turns Remote Control off, and the two policy-dependent names the
   *  wrapper cleared from the daemon's env. Empty for a plain seat. */
  warnings: string[];
}

/** A seat's env, stated rather than inherited: the core's env is whatever started it (the app, a first CLI call), while
 *  the daemon's is what seats get today, since the daemon starts the tmux server. Throws naming the key, never a value.
 *  A Remote Control seat loses the names that switch Remote Control off, stated and core alike, unless it set them itself. */
export function seatEnvironment(seat: Readonly<Record<string, string>> = {}, daemon: NodeJS.ProcessEnv = process.env, hints: SeatLaunchHints = {}): SeatEnvironment {
  const remoteControlNames = hints.remoteControl === true ? REMOTE_CONTROL_ENV_NAMES : [];
  const inherited = withoutParentSessionEnv(daemon).env;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(inherited)) {
    // workspaces-6n4e9: inherited process.env can carry names outside POSIX identifiers (e.g. npm 11's
    // npm_package_bin_openrig-tui or bash exported functions BASH_FUNC_foo%%) that a login shell cannot
    // reference and hc does not validate. Drop non-identifier inherited names rather than failing launch;
    // caller-supplied `seat` entries merged below remain strictly validated and still throw.
    if (value !== undefined && ENV_NAME.test(key) && !key.startsWith("HC_") && !HOST_ENV_KEYS.includes(key)
      && !OPERATOR_SECRET_ENV_NAMES.includes(key) && !remoteControlNames.includes(key)) env[key] = value;
  }
  // An empty value keeps a stale policy from pinning over config.json, as on tmux. Explicit seat settings win.
  Object.assign(env, { OPENRIG_TRANSCRIPTS_LINES: "", OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS: "" }, seat);
  for (const [key, value] of Object.entries(env)) {
    if (!ENV_NAME.test(key)) throw new Error(`invalid environment name ${JSON.stringify(key)}`);  // hc accepts "A=B" and ""
    if (value.includes("\0")) throw new Error(`environment value of ${key} holds a NUL`);
  }
  const candidates = [...PARENT_SESSION_ENV_KEYS, "CLAUDE_EFFORT", ...HOST_ENV_KEYS, ...OPERATOR_SECRET_ENV_NAMES, ...remoteControlNames];
  // workspaces-cn79: never the HC_ names. Inside the seat's terminal they are that terminal's own, which hc sets (whoami, the runner's
  // status and title read HC_TERMINAL_ID; hc's sweep reads HC_SCOPE); the inherited ones were already dropped above.
  return { env, unset: candidates.filter((key) => !(key in env) && !key.startsWith("HC_")), warnings: hints.remoteControl === true ? [...remoteControlEnvWarnings(env), ...remoteControlClearedWarnings(daemon, seat)] : [] };
}

/** What a seat's terminal was last made with: the working folder, the seat's own env and the launch hints. hc has no way to read a
 *  terminal's launch environment back (see SESSION_ENV_LABEL_PREFIX), and a terminal that is respawned (OF-200: the restart of an
 *  agent that is its terminal's own program ends the terminal and runs a new one) starts from the env it is given. Without this a
 *  respawn that names no env would start the agent with the daemon's env alone, losing the seat's own names (a per-seat CODEX_HOME,
 *  the OpenRig identity) that the first launch carried. Kept by the adapter that made the terminal, so it is empty after a daemon
 *  restart; HcLifecycle then falls back to the identity names the launch wrote as labels. */
export interface SeatLaunchRecord { cwd?: string; env?: Readonly<Record<string, string>>; hints?: SeatLaunchHints }

export class SeatLaunchRecords {
  private readonly records: Map<string, SeatLaunchRecord> = new Map();
  private rebuild: ((identity: Readonly<Record<string, string>>) => Record<string, string>) | undefined;
  private credentials: RespawnCredentialIssuer | undefined;

  /** What the daemon can say of a seat's launch env when it kept no record (it restarted since): given the identity names the launch wrote as labels, the
   *  env to respawn with (OF-200 review F3: the daemon URL and the shim PATH are the daemon's, not a label's). Set once by the daemon at startup. */
  rebuildFrom(rebuild: (identity: Readonly<Record<string, string>>) => Record<string, string>): void { this.rebuild = rebuild; }
  restartEnv(identity: Record<string, string>): Record<string, string> { return this.rebuild ? this.rebuild(identity) : identity; }
  /** workspaces-8en0: the daemon's seat-credential issuer for respawns, set once at startup. */
  issueCredentialsWith(issuer: RespawnCredentialIssuer): void { this.credentials = issuer; }
  /** A respawn's env with a fresh seat credential for the seat it names (OPENRIG_NODE_ID), in place of whatever credential it carried: every new
   *  program gets its own (handoffs/workspaces-8en0.md §5). With no issuer, no seat named, or no current generation, the env carries none. The
   *  give-back returns the credential when the respawn does not happen. */
  withFreshCredential(env: Readonly<Record<string, string>>): { ok: true; env: Record<string, string>; giveBack: () => void; credentialMissing: boolean } | { ok: false; code: "seat_credential_revoke_failed"; message: string } {
    const rest = Object.fromEntries(Object.entries(env).filter(([key]) => key !== SEAT_CREDENTIAL_ENV));
    const seat = rest["OPENRIG_NODE_ID"];
    const noCredentialGiveBack = (): void => undefined;
    if (!this.credentials) return { ok: true, env: rest, giveBack: noCredentialGiveBack, credentialMissing: false };
    if (!seat) return { ok: false, code: "seat_credential_revoke_failed", message: "The seat could not be identified for credential revocation; the respawn was refused." };
    const issued = this.credentials.issue(nodeId(seat));
    if (!issued.ok) return issued;
    return { ok: true, env: issued.value ? { ...rest, [SEAT_CREDENTIAL_ENV]: issued.value } : rest, giveBack: () => { issued.giveBack(); }, credentialMissing: issued.value === null };
  }
  remember(seat: string, record: SeatLaunchRecord): void { this.records.set(seat, record); }
  recall(seat: string): SeatLaunchRecord | undefined { return this.records.get(seat); }
}
