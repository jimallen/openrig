const TEST_CONTROLS = new Set([
  "OPENRIG_E2E_REAL_CODEX",
  "OPENRIG_HC_TRIPWIRE_PROBE_BASE",
  "OPENRIG_HC_TRIPWIRE_PROBE_BREAK_REGISTRY",
  "OPENRIG_HC_TRIPWIRE_PROBE_CLEANS",
]);

/** An inherited seat or daemon selector that must not reach Node test workers. */
export function isInheritedTestSelector(key: string): boolean {
  return (key.startsWith("OPENRIG_") && !key.startsWith("OPENRIG_TEST_") && !TEST_CONTROLS.has(key))
    || key.startsWith("RIGGED_") || key.startsWith("HC_");
}
