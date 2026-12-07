// The request context's typed slot for this host's rig-spec overlay selector (workspaces-j6qm U2).
// createApp puts the composition root's SpecHostSelectorResolver here once per request, and routes
// read it from the same typed key so neither side casts the key or the value.
// Types only: there is no runtime here, no installed global and no default.
import type { SpecHostSelectorResolver } from "../domain/rigspec-host-overlay.js";

declare module "hono" {
  interface ContextVariableMap {
    /** Resolves this host's overlay selector (`host.name` + `self_host_identity`). */
    specHostSelector: SpecHostSelectorResolver | undefined;
    /** Optional override for the installed kernel specs directory (default: shipped specs/rigs/launch/kernel/). */
    kernelSpecRoot: string | undefined;
  }
}
