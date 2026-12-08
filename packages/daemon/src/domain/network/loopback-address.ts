// loopback-address.ts — the one loopback address rule across the daemon and the CLI (workspaces-06u5 review F1, workspaces-p4o6). Pure.

/** Whether an address the daemon binds or a peer connects from is loopback: 127.0.0.0/8, ::1, an IPv4-mapped loopback, or `localhost`.
 *  Anything else (0.0.0.0, ::, a tailnet or LAN address, a hostname) is not. */
export function isLoopbackAddress(address: string | null | undefined): boolean {
  if (!address) return false;
  const a = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (a === "localhost" || a === "::1") return true;
  const v4 = a.startsWith("::ffff:") ? a.slice("::ffff:".length) : a;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}
