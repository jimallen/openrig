// The NARROW `@openrig/daemon/seat-guard` public surface (workspaces-q0ygw.6): the EDG SeatGuard adapter over the seat's rig-body
// guard, for the CLI composition root that builds `rig graph`'s runner. workspaces-vqugr: plus the composed EDG guard (rig-body, then
// the operator's `policies.edg.pre_tool_use_guard`), which both EDG composition roots install.
export { RigBodySeatGuard, posixCommandLine, posixWord } from "./adapters/rig-body-seat-guard.js";
export { edgSeatGuard, EDG_PRE_TOOL_USE_GUARD_KEY } from "./adapters/pre-tool-use-seat-guard.js";
