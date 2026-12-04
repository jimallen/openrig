import type { RuntimeVerification } from "./bootstrap-types.js";

/** Persistence questions owned by runtime verification. */
export interface RuntimeVerifications {
  /** TRANSITIONAL: the holder and this port use one connection. */
  sharesConnectionWith(handle: unknown): boolean;
  /** Record this result and return the existing id when this runtime was already recorded. */
  record(verification: RuntimeVerification): string;
  /** Latest recorded version for this runtime, including a recorded null. */
  latestVersion(runtime: string): string | null;
}
