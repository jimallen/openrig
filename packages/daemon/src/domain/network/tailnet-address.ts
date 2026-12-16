// tailnet-address.ts — whether an address is a tailnet address, and which of a host's interface addresses is its tailnet one. Pure: the
// caller reads the interfaces (the daemon's bind plan and peer-trust gate, the CLI's client).
//
// Moved here from middleware/auth-bearer-token.ts (isTailscaleBind, findTailscaleIpInInterfaces; workspaces-annq, CoS ruling
// 2026-11-27) so the daemon and the CLI read one rule. That middleware went with the tokens (workspaces-06u5).

/**
 * A tailscale CGNAT IPv4 (100.64.0.0/10: first octet exactly 100, second 64..127 inclusive; 100.63.x.x and 100.128.x.x are not) or an
 * address under the tailnet ULA IPv6 prefix (fd7a:115c:a1e0::/48), brackets allowed. Literal addresses only: a hostname is not one.
 */
export function isTailnetAddress(host: string | undefined | null): boolean {
  if (!host) return false;
  const trimmed = host.trim().toLowerCase();
  const ipv4Match = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(trimmed);
  if (ipv4Match) {
    const firstOctet = ipv4Match[1];
    const secondOctet = ipv4Match[2];
    if (firstOctet === undefined || secondOctet === undefined) {
      throw new Error("IPv4 address matched without octet capture groups");
    }
    const first = parseInt(firstOctet, 10);
    const second = parseInt(secondOctet, 10);
    return first === 100 && second >= 64 && second <= 127;
  }
  const cleaned = trimmed.replace(/^\[|\]$/g, "");
  return cleaned.startsWith("fd7a:115c:a1e0:");
}

/** The first non-internal tailnet address among a host's interface addresses, or null when it has none. */
export function tailnetAddressAmong(addresses: readonly { address: string; internal: boolean }[]): string | null {
  for (const addr of addresses) if (!addr.internal && isTailnetAddress(addr.address)) return addr.address;
  return null;
}

/** Every non-internal tailnet address among a host's interface addresses, in order (workspaces-06u5: an explicit bind must name one). */
export function tailnetAddressesAmong(addresses: readonly { address: string; internal: boolean }[]): string[] {
  return addresses.filter((addr) => !addr.internal && isTailnetAddress(addr.address)).map((addr) => addr.address);
}
