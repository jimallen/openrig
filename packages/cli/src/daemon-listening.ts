// workspaces-annq: where this host's daemon listens, read from its /healthz `bind` block. A daemon that started before its tailnet
// address existed listens on loopback only, so other hosts cannot reach it; until now that showed only as a journal warning on the
// host, and every message to it from another host failed silently. `rig status` and `rig host list` say so.

// workspaces-06u5: the daemon listens only on its tailnet address, so a default bind with no tailnet address has no listener at all;
// a test home's daemon reports mode `test` (the loopback test listener).

/** How the daemon chose its listeners: the default tailnet bind, an explicit tailnet address, or a test home's loopback test listener. */
export type DaemonBindMode = "explicit" | "default" | "test";

/** The daemon's /healthz `bind` block (S20; `tailnet` since workspaces-annq; absent on an older daemon). */
export interface DaemonBindHealth {
  mode: DaemonBindMode;
  hosts: string[];
  tailscaleDetected: boolean;
  tailnet?: "off" | "waiting" | "bound";
}

// /healthz names these fields, but each value is still checked below.
type DaemonBindInput = Record<string, unknown> & Partial<Record<keyof DaemonBindHealth, unknown>>;

/** The `bind` block of a /healthz body, or null when there is none or it is malformed. */
export function bindHealthOf(body: unknown): DaemonBindHealth | null {
  if (typeof body !== "object" || body === null) return null;
  const bind = (body as { bind?: unknown }).bind;
  if (typeof bind !== "object" || bind === null) return null;
  const b: DaemonBindInput = bind as Record<string, unknown>;
  if ((b.mode !== "explicit" && b.mode !== "default" && b.mode !== "test") || !Array.isArray(b.hosts) || !b.hosts.every((h) => typeof h === "string")
    || typeof b.tailscaleDetected !== "boolean") return null;
  const tailnet = b.tailnet === "off" || b.tailnet === "waiting" || b.tailnet === "bound" ? b.tailnet : undefined;
  return { mode: b.mode, hosts: b.hosts, tailscaleDetected: b.tailscaleDetected, ...(tailnet ? { tailnet } : {}) };
}

/** One line naming where the daemon listens. A default bind waiting for its tailnet address is the warning case. */
export function describeListening(bind: DaemonBindHealth): string {
  const hosts = bind.hosts.join(" + ");
  if (bind.mode === "explicit") return `Listening: ${hosts} (explicit bind)`;
  if (bind.mode === "test") return `Listening: ${hosts} (test listener)`;
  if (bind.tailnet === "waiting") {
    return "Listening: nowhere yet (no tailnet address): nothing can reach this daemon; it opens the tailnet listener when the address appears";
  }
  return `Listening: ${hosts}`;
}

/** The warning `rig host list` prints for this host, or null when there is nothing to warn about. */
export function loopbackOnlyWarning(bind: DaemonBindHealth | null): string | null {
  if (!bind || bind.mode !== "default" || bind.tailnet !== "waiting") return null;
  return "! This host's daemon has no listener yet (no tailnet address): nothing can reach it, and messages to it fail. It opens the tailnet listener when the address appears.";
}
