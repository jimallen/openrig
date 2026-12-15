// workspaces-19wdz (43k2 G20, F506): the anti-corruption point between the seat services' domain codes and the HTTP wire.
//
// The seat services (lifecycle, handover, in-place restart, switch-client) report that the terminal could not be probed as
// `terminal_probe_failed`: the domain names the terminal, not the backend. The wire code clients already read is
// `tmux_probe_failed`, and it stays unchanged (exec-cos ruling, 2026-12-15). Every route that sends one of those results
// sends it through here; every other code passes through as it is.

/** The domain's terminal-probe failure code. */
export const DOMAIN_TERMINAL_PROBE_FAILED = "terminal_probe_failed";
/** The unchanged wire code for it. */
export const WIRE_TERMINAL_PROBE_FAILED = "tmux_probe_failed";

/** A seat service result as the wire carries it. */
export function seatWireResult<T extends object>(result: T): T | (Omit<T, "code"> & { code: typeof WIRE_TERMINAL_PROBE_FAILED }) {
  if (!("code" in result)) return result;
  const { code, ...rest } = result;
  return code === DOMAIN_TERMINAL_PROBE_FAILED ? { ...rest, code: WIRE_TERMINAL_PROBE_FAILED } : result;
}
