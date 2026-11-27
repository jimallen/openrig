// terminal-token-policy.ts — which terminal bearer token the daemon requires on its terminal-class routes (attach, type into a seat, read
// its screen, its transcripts). Pure: the caller passes what it knows (the addresses it binds, the tokens in its environment, and a way to
// read or make the instance's token file).
//
// workspaces-o9o.78 (Jim, 2026-11-17: "Token when non-loopback"): the terminal token is required whenever the daemon listens beyond
// loopback, the tailnet included. A daemon that listens on loopback only stays tokenless.
// workspaces-annq (Jim, 2026-11-26: "Always hold the token"): a DEFAULT bind holds the token even while it listens on loopback only,
// because it opens its tailnet listener when the address appears. Only an explicit loopback bind (OPENRIG_BIND_HOST=127.0.0.1) stays
// tokenless.

/** The instance's terminal token file, under OPENRIG_HOME. The same host's rig CLI already sends its contents (cli client.ts). */
export const TERMINAL_TOKEN_FILE = "terminal-token";

/** Whether an address the daemon binds or a peer connects from is loopback: 127.0.0.0/8, ::1, an IPv4-mapped loopback, or `localhost`.
 *  Anything else (0.0.0.0, ::, a tailnet or LAN address, a hostname) is not. */
export function isLoopbackAddress(address: string | null | undefined): boolean {
  if (!address) return false;
  const a = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (a === "localhost" || a === "::1") return true;
  const v4 = a.startsWith("::ffff:") ? a.slice("::ffff:".length) : a;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

/** Whether the daemon must require the terminal token: it is a default bind (it may join the tailnet later, workspaces-annq), or it
 *  listens on at least one address that is not loopback. */
export function terminalTokenRequired(bindHosts: readonly string[], defaultBind = false): boolean {
  return defaultBind || bindHosts.length === 0 || bindHosts.some((h) => !isLoopbackAddress(h));
}

/** What the daemon knows at startup when it decides its terminal token. */
export interface TerminalTokenInput {
  /** The hosts the daemon binds (the bind plan's). */
  bindHosts: readonly string[];
  /** workspaces-annq: the bind plan is the default one (no OPENRIG_BIND_HOST), which opens a tailnet listener when the address appears.
   *  Required, so no caller can leave Jim's "always hold the token" rule out by omission (DDD review Q001). */
  defaultBind: boolean;
  /** OPENRIG_TERMINAL_BEARER_TOKEN, when set. */
  envToken?: string | null;
  /** The outbound port: the instance's terminal token file's contents, made first when absent. Called only when a token is required and
   *  the environment supplies none. */
  readOrCreateFile?: () => string;
}

/**
 * The terminal token: the environment's; else, when the daemon listens beyond loopback (a public bind included) or is a default bind
 * (workspaces-annq), the instance's token file; else none (an explicit loopback bind: no token required). workspaces-o9o.78 review F3 (CoS decision (c)): the operator token
 * (OPENRIG_AUTH_BEARER_TOKEN) never stands in for it. These are exactly the two sources the rig CLI, the TUI and `rig mcp serve` read
 * (cli client.ts), so client and daemon agree by construction, and the file other hosts are told to copy never carries the operator
 * credential.
 */
export function decideTerminalToken(input: TerminalTokenInput): string | null {
  const env = input.envToken?.trim();
  if (env) return env;
  if (!terminalTokenRequired(input.bindHosts, input.defaultBind)) return null;
  if (!input.readOrCreateFile) throw new Error("The daemon listens beyond loopback and has no terminal token source.");
  return input.readOrCreateFile();
}

/** After a listener is up: the problem when it listens beyond loopback with no terminal token (the daemon then stops), else null. */
export function listenerTokenProblem(listenedAddress: string, terminalToken: string | null): string | null {
  return isLoopbackAddress(listenedAddress) || terminalToken
    ? null
    : `The daemon is listening on ${listenedAddress}, beyond loopback, with no terminal token: terminal-class routes would be open to that network. Stopping.`;
}

/** The addresses this home's own daemon serves beyond loopback, as the client knows them. */
export interface HomeDaemonAddresses {
  /** This host's tailnet address (the one a default bind opens its tailnet listener on), or null when it has none. */
  tailnetAddress: string | null;
  /** The host this home's daemon.json records (an explicit bind), or null when it records none. */
  recordedHost: string | null;
}

/** An address as a host compares: brackets off, lower case, an IPv4-mapped IPv6 unwrapped. */
function hostKey(host: string): string {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h.startsWith("::ffff:") && /^::ffff:\d{1,3}(\.\d{1,3}){3}$/.test(h) ? h.slice("::ffff:".length) : h;
}

/**
 * workspaces-annq (CoS ruling, 2026-11-27: "fail closed"): whether this home's client may send the home's terminal token to `targetUrl`.
 * Only to an address this home's daemon serves: loopback, this host's tailnet address, or the host its daemon.json records. Any other
 * host (another tailnet host, a LAN or public address, any hostname but localhost, an unparseable URL) gets no token, so a direct
 * OPENRIG_URL or an explicit client address naming another machine never carries it off the box; a write there gets that daemon's 401.
 */
export function homeTokenMaySendTo(targetUrl: string, home: HomeDaemonAddresses): boolean {
  let host: string;
  try {
    host = new URL(targetUrl).hostname;
  } catch {
    return false;
  }
  if (!host) return false;
  if (isLoopbackAddress(host)) return true;
  const key = hostKey(host);
  return [home.tailnetAddress, home.recordedHost].some((own) => own !== null && own.trim() !== "" && hostKey(own) === key);
}
