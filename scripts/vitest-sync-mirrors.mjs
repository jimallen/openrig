import { syncMirrors } from "./mirror-skills.mjs";

/**
 * Vitest globalSetup hook: ensures generated skill mirrors exist before any
 * direct `vitest run` invocation on a fresh clone (even when npm pretest/build
 * has not been run yet). Fast (~3 ms when already in sync) and idempotent.
 */
export function setup() {
  syncMirrors();
}
