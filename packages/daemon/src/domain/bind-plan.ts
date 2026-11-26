// OPR.0.5.5.20 — DAEMON BIND PROVENANCE: the pure bind-plan resolver. Bind intent
// reaches the daemon ONLY through the dedicated OPENRIG_BIND_HOST surface; the
// overloaded routing env (OPENRIG_HOST/RIGGED_HOST — a client endpoint any managed
// environment may inject) can NEVER select the single-bind branch. The lived cost of
// the old conflation: the parent daemon inherited OPENRIG_HOST=127.0.0.1 from a
// maintenance command run in a managed environment and silently lost its Tailscale
// listener (operator baton qitem-20260827070400). This re-grounds the
// auth-bearer-tailscale-trust ruling — explicit opt-in vs default — on a channel that
// managed environments never inject; it does not overturn it.
//
// workspaces-annq: the default plan is no longer fixed at boot. A daemon that started
// before its tailnet address existed (Sparky, booted with Tailscale logged out) listened
// on loopback only and never rebound, so other hosts' messages failed silently. The plan
// names that state (`tailnet: "waiting"`), and the daemon re-checks and opens the tailnet
// listener when the address appears (tailnetListenerToOpen, withTailnetListener).

import { isLoopbackAddress } from "./terminal-token-policy.js";

/** The tailnet listener: `off` for an explicit bind (the operator chose the host), `waiting` for a default bind that listens on
 *  loopback only (other hosts cannot reach it until the tailnet address appears), `bound` once a tailnet listener is planned. */
export type TailnetListenerState = "off" | "waiting" | "bound";

export interface BindPlanInput {
  /** The DEDICATED bind-intent env (OPENRIG_BIND_HOST). Whitespace-only = absent. */
  bindHostEnv: string | undefined;
  /** The overloaded ROUTING env (OPENRIG_HOST/RIGGED_HOST) — observed for provenance
   *  honesty, never consulted for bind policy. */
  routingHostEnv: string | undefined;
  /** The active tailscale interface IP, when present. */
  tailscaleIp: string | null;
}

export interface BindPlan {
  mode: "explicit" | "default";
  hosts: string[];
  tailscaleDetected: boolean;
  /** workspaces-annq: whether this daemon listens on the tailnet, or is waiting for its address. */
  tailnet: TailnetListenerState;
  /** Set when a routing env value was present and IGNORED for bind policy — the
   *  provenance line the daemon logs so the ignore is never silent. */
  ignoredRoutingHost?: string;
}

export function resolveBindPlan(input: BindPlanInput): BindPlan {
  const bindHost = input.bindHostEnv?.trim() || undefined;
  const routingHost = input.routingHostEnv?.trim() || undefined;
  const tailscaleDetected = input.tailscaleIp !== null;
  if (bindHost) {
    return { mode: "explicit", hosts: [bindHost], tailscaleDetected, tailnet: "off" };
  }
  const hosts = input.tailscaleIp ? ["127.0.0.1", input.tailscaleIp] : ["127.0.0.1"];
  return {
    mode: "default",
    hosts,
    tailscaleDetected,
    tailnet: tailnetStateOf(hosts),
    ...(routingHost ? { ignoredRoutingHost: routingHost } : {}),
  };
}

function tailnetStateOf(hosts: readonly string[]): TailnetListenerState {
  return hosts.some((host) => !isLoopbackAddress(host)) ? "bound" : "waiting";
}

/** workspaces-annq: the tailnet address a default bind should open a listener on now: the observed address when the plan does not
 *  listen there yet; null for an explicit bind, when there is no tailnet address, or when the plan already listens on it. */
export function tailnetListenerToOpen(plan: BindPlan, observedTailnetIp: string | null): string | null {
  if (plan.mode !== "default" || !observedTailnetIp) return null;
  return plan.hosts.includes(observedTailnetIp) ? null : observedTailnetIp;
}

/** The plan once a default bind's tailnet listener is up on `host`. */
export function withTailnetListener(plan: BindPlan, host: string): BindPlan {
  const hosts = plan.hosts.includes(host) ? plan.hosts : [...plan.hosts, host];
  return { ...plan, hosts, tailscaleDetected: true, tailnet: tailnetStateOf(hosts) };
}
