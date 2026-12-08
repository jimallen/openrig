// The NARROW `@openrig/daemon/daemon-endpoint` public surface (workspaces-06u5): where this host's clients reach its daemon. The daemon
// listens only on this host's tailnet address (a test home: the loopback test listener), so a client computes the daemon's own bind plan
// from the same inputs and dials its host. Pure domain modules only; the caller reads the interfaces, the environment and the homes.
export { resolveBindPlan, type BindPlan, type BindPlanInput, type BindPlanResult } from "./domain/network/bind-plan.js";
export { daemonEndpoint, endpointOfBindPlan, isOwnHostAddress, NO_TAILNET_ADDRESS_REASON, type DaemonEndpoint } from "./domain/network/daemon-endpoint.js";
export { isDefaultOpenRigHome } from "./domain/default-home.js";
export { tailnetAddressAmong, tailnetAddressesAmong } from "./domain/network/tailnet-address.js";
