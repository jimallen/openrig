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

// workspaces-06u5 (Jim, 2026-12-03, "Trust the tailnet"): the daemon listens only on this host's tailnet address. There is no loopback
// listener: same-host clients reach the daemon through the tailnet like any other peer. The CoS's rulings, 2026-12-03:
// - D1: an explicit bind (OPENRIG_BIND_HOST, which `--host` and a file-sourced daemon.host set) is accepted only when it is one of this
//   host's tailnet addresses; any other value (loopback, a LAN address, 0.0.0.0, a hostname) refuses start with the reason. With no
//   tokens, a LAN bind would serve the LAN with no auth.
// - D2: a loopback listener exists only for tests: OPENRIG_TEST_LISTENER=loopback, honoured only when OPENRIG_HOME is not the account's
//   default ~/.openrig. The default home can never select it.
// - D6: a default bind with no tailnet address opens no listener; it is `waiting`, says why, and opens the tailnet listener when the
//   address appears (the workspaces-annq watch).

import { NO_TAILNET_ADDRESS_REASON } from "./daemon-endpoint.js";
import { isTailnetAddress } from "./tailnet-address.js";
import { isLoopbackAddress } from "./loopback-address.js";

/** The tailnet listener: `off` for the test listener (loopback, no tailnet), `waiting` for a bind with no tailnet address yet (no
 *  listener at all: nothing can reach the daemon until the address appears), `bound` once the tailnet listener is planned. */
export type TailnetListenerState = "off" | "waiting" | "bound";

/** The only value OPENRIG_TEST_LISTENER takes. */
export const TEST_LISTENER_LOOPBACK = "loopback";

export interface BindPlanInput {
  /** The DEDICATED bind-intent env (OPENRIG_BIND_HOST). Whitespace-only = absent. */
  bindHostEnv: string | undefined;
  /** The overloaded ROUTING env (OPENRIG_HOST/RIGGED_HOST) — observed for provenance
   *  honesty, never consulted for bind policy. */
  routingHostEnv: string | undefined;
  /** This host's tailnet address the default bind listens on (the first one), when present. */
  tailscaleIp: string | null;
  /** Every tailnet address this host has: an explicit bind must name one of them (D1). */
  hostTailnetAddresses: readonly string[];
  /** OPENRIG_TEST_LISTENER (D2). Whitespace-only = absent. */
  testListenerEnv: string | undefined;
  /** Whether OPENRIG_HOME is the account's default ~/.openrig, which can never select the test listener (D2). */
  defaultHome: boolean;
}

export interface BindPlan {
  mode: "explicit" | "default" | "test";
  hosts: string[];
  tailscaleDetected: boolean;
  /** workspaces-annq: whether this daemon listens on the tailnet, or is waiting for its address. */
  tailnet: TailnetListenerState;
  /** Set when a routing env value was present and IGNORED for bind policy — the
   *  provenance line the daemon logs so the ignore is never silent. */
  ignoredRoutingHost?: string;
}

/** A bind plan, or the reason the daemon refuses to start. */
export type BindPlanResult = { ok: true; plan: BindPlan } | { ok: false; reason: string };

/** Why a daemon with no tailnet address has no listener yet (D6). */
/** Why a default bind has no listener: the one D6 wording, shared with the clients' endpoint rule (daemon-endpoint.ts). */
export const WAITING_FOR_TAILNET_REASON: typeof NO_TAILNET_ADDRESS_REASON = NO_TAILNET_ADDRESS_REASON;

export function resolveBindPlan(input: BindPlanInput): BindPlanResult {
  const nonEmptyTrimmed = (v: string | undefined): string | undefined => {
    const trimmed = v?.trim();
    return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
  };
  const bindHost = nonEmptyTrimmed(input.bindHostEnv);
  const routingHost = nonEmptyTrimmed(input.routingHostEnv);
  const testListener = nonEmptyTrimmed(input.testListenerEnv);
  const tailscaleDetected = input.tailscaleIp !== null;
  if (testListener !== undefined) {
    if (testListener !== TEST_LISTENER_LOOPBACK) {
      return { ok: false, reason: `OPENRIG_TEST_LISTENER=${testListener} is not a test listener; the only one is "${TEST_LISTENER_LOOPBACK}".` };
    }
    if (input.defaultHome) {
      return { ok: false, reason: "OPENRIG_TEST_LISTENER is for a test home only: the default home ~/.openrig listens only on the tailnet. Unset it, or set OPENRIG_HOME to a test home." };
    }
    if (bindHost) {
      return { ok: false, reason: `OPENRIG_TEST_LISTENER and OPENRIG_BIND_HOST=${bindHost} are both set; a test daemon listens on loopback only. Unset OPENRIG_BIND_HOST.` };
    }
    return { ok: true, plan: { mode: "test", hosts: ["127.0.0.1"], tailscaleDetected, tailnet: "off" } };
  }
  if (bindHost) {
    if (!isHostTailnetAddress(bindHost, input.hostTailnetAddresses)) {
      const own = input.hostTailnetAddresses.length > 0 ? `this host's tailnet addresses are ${input.hostTailnetAddresses.join(", ")}` : "this host has no tailnet address";
      return { ok: false, reason: `The daemon listens only on this host's tailnet address, and ${bindHost} is not one (${own}). Remove the bind host (--host, daemon.host, OPENRIG_BIND_HOST) or set it to a tailnet address of this host.` };
    }
    return { ok: true, plan: { mode: "explicit", hosts: [bindHost], tailscaleDetected, tailnet: "bound" } };
  }
  const hosts = input.tailscaleIp ? [input.tailscaleIp] : [];
  return {
    ok: true,
    plan: {
      mode: "default",
      hosts,
      tailscaleDetected,
      tailnet: hosts.length > 0 ? "bound" : "waiting",
      ...(routingHost ? { ignoredRoutingHost: routingHost } : {}),
    },
  };
}

function isHostTailnetAddress(host: string, hostTailnetAddresses: readonly string[]): boolean {
  if (!isTailnetAddress(host)) return false;
  const spelled = normalized(host);
  return hostTailnetAddresses.some((own) => normalized(own) === spelled);
}

function normalized(address: string): string {
  return address.trim().toLowerCase().replace(/^\[|\]$/g, "");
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
  return { ...plan, hosts, tailscaleDetected: true, tailnet: "bound" };
}

/**
 * After a listener is up: the problem with the address it actually bound, or null. The plan decides where the daemon listens; this checks
 * what the OS bound against it (fail closed: the daemon then stops), because a listener anywhere else would be reached by peers the trust
 * gate cannot name. A tailnet address is fine; loopback only for the test plan (D2); anything else (0.0.0.0, ::, a LAN address) stops it.
 */
export function listenerAddressProblem(plan: Pick<BindPlan, "mode">, listenedAddress: string): string | null {
  if (isTailnetAddress(listenedAddress)) return null;
  if (plan.mode === "test" && isLoopbackAddress(listenedAddress)) return null;
  return `The daemon is listening on ${listenedAddress}, which is not this host's tailnet address${plan.mode === "test" ? " or the test loopback" : ""}: ` +
    "it trusts every tailnet peer with no token, so it must not listen anywhere else. Stopping.";
}
