import type { BundleContentRouting } from "./bundle-content-routing.js";

// How a bundle routing failure is recorded and reported. Kept apart from bundle-content-routing.ts, which loads the workspace context's
// ports at runtime (and that loads bundle's), so the bundle ports can publish these without a load cycle (workspaces-43k2.38).

/** The message of anything thrown or rejected, including values that are not Errors (null, undefined, strings). */
export function thrownMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** One human-readable warning per routing failure, for the result's warnings list. */
export function routingFailureWarnings(routing: BundleContentRouting | undefined): string[] {
  return (routing?.routingFailures ?? []).map((f) => `Bundle ${f.kind} routing failed: ${f.error}`);
}

/** The routing of a bundle whose routing threw before any content was routed: one "bundle" failure carrying what was thrown. */
export function bundleRoutingFailed(err: unknown): BundleContentRouting {
  return { routingFailures: [{ kind: "bundle", error: thrownMessage(err) }] };
}
