// OF-82: removes the fixture homes that test/hermetic-env.setup.ts created but whose own `afterAll`
// never ran. vitest does not run hooks for a file whose tests are all skipped (describe.skip,
// skipIf), yet the setup file has already created that worker's `.openrig-test-fixture-home-*`
// and `-user-home` pair by then. A globalSetup runs in the main process and its teardown runs
// once at the end of the run, so it is the one place that cannot be skipped by a skipped file.
//
// Contract with the setup file: `setup` publishes a registry directory in
// OPENRIG_TEST_FIXTURE_REGISTRY (inherited by the worker processes). A worker that creates a
// fixture home writes a file there holding the home's absolute path. `teardown` removes every
// registered home and its `-user-home` sibling, then the registry. Nothing is matched by name in
// the shared temp dir, so a concurrent run's homes are never touched. Idempotent: several vitest
// projects may each load this file in the same main process.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestProject } from "vitest/node";
import {
  createHcScratchRegistry, describeLeak, findLeakedHcScratch, HC_SCRATCH_REGISTRY_ENV, ownsHcScratchRegistry,
} from "./hc-scratch-tripwire.js";
import { asError, cleanupError, throwCleanupFailures } from "./fixture-cleanup.js";

export const FIXTURE_REGISTRY_ENV = "OPENRIG_TEST_FIXTURE_REGISTRY";
// The pid of the main process that created the registry. A vitest started from inside a test
// inherits both variables; seeing another pid there, it makes its own registry instead of reusing
// (and later removing) the outer run's.
export const FIXTURE_HOME_PREFIX = ".openrig-test-fixture-home-";
/** The short state dir the setup file makes where the fixture home's own socket path would be over the platform limit (macOS). */
export const FIXTURE_SHORT_STATE_PREFIX = ".oh-";
const OWNER_ENV = "OPENRIG_TEST_FIXTURE_REGISTRY_OWNER";
const ownsRegistry = () => process.env[OWNER_ENV] === String(process.pid);

// hc cutover W8/W20: the run's private hc cores. `setup` makes a registry of them (test/hc-scratch-tripwire.ts); every
// `startHcScratch` of this run registers its root there; `teardown` fails the run when a registered root is still on disk.
// Only the process that made the registry reads it: a worker that calls `teardown()` in process (fixture-home-cleanup.test.ts)
// inherits the variables with the main process's pid as owner, so it neither scans nor removes the run's live roots.

export function setup(project?: TestProject): void {
  if (project) {
    project.config.env ??= {};
    project.config.env["OPENRIG_TEST_WORKER_ISOLATED"] = String(project.config.isolate);
  }
  const registry = process.env[FIXTURE_REGISTRY_ENV];
  if (!(ownsRegistry() && registry && fs.existsSync(registry))) {
    process.env[FIXTURE_REGISTRY_ENV] = fs.mkdtempSync(path.join(os.tmpdir(), ".openrig-test-fixture-registry-"));
    process.env[OWNER_ENV] = String(process.pid);
  }
  createHcScratchRegistry(process.env, os.tmpdir());
}

/**
 * workspaces-o9o.150: vitest 4 prints an error a global teardown throws ("error during close") but no longer fails the run for
 * it. So ANY failure here sets the exit code before it is rethrown: a leaked root, and equally a registry the scan cannot read
 * or parse (fail closed, as the tripwire itself does). The throw still prints what failed.
 */
export function teardown(): void {
  try {
    teardownOnce();
  } catch (error) {
    process.exitCode = 1;
    throw error;
  }
}

function teardownOnce(): void {
  // Read what the hc part needs first: the fixture part below may return early or clear the shared variables.
  const hcRegistry = ownsHcScratchRegistry() ? process.env[HC_SCRATCH_REGISTRY_ENV] : null;
  // Every step runs whatever an earlier one refused; teardown() sets the exit code for the one throw at the end.
  const failures: Error[] = [];
  try {
    removeFixtureHomes();
  } catch (error) {
    failures.push(asError(error));
  }
  // Last, after the fixture homes are gone, so a failing tripwire never leaves them behind.
  if (hcRegistry) {
    // Literal keys (HC_SCRATCH_REGISTRY_ENV, HC_SCRATCH_REGISTRY_OWNER_ENV); fixture-home-cleanup.test.ts pins that teardown clears them.
    delete process.env["OPENRIG_TEST_HC_SCRATCH_REGISTRY"];
    delete process.env["OPENRIG_TEST_HC_SCRATCH_REGISTRY_OWNER"];
    try {
      const leaked = findLeakedHcScratch(hcRegistry);
      // The message names which roots were left and which test asked for them.
      if (leaked.length > 0) failures.push(new Error(describeLeak(leaked)));
    } catch (error) {
      failures.push(asError(error));
    }
    try { fs.rmSync(hcRegistry, { recursive: true, force: true }); } catch (error) { failures.push(cleanupError("remove the hc scratch registry", hcRegistry, error)); }
  }
  throwCleanupFailures(failures);
}

function removeFixtureHomes(): void {
  const registry = process.env[FIXTURE_REGISTRY_ENV];
  if (!ownsRegistry() || !registry || !fs.existsSync(registry)) return;
  const failures: Error[] = [];
  for (const entry of fs.readdirSync(registry)) {
    const entryPath = path.join(registry, entry);
    let home: string;
    try { home = fs.readFileSync(entryPath, "utf8"); } catch (error) { failures.push(cleanupError("read fixture registry entry", entryPath, error)); continue; }
    // Only paths this suite names as fixture homes are ever removed, whatever a registry file says.
    if (!path.basename(home).startsWith(FIXTURE_HOME_PREFIX) && !path.basename(home).startsWith(FIXTURE_SHORT_STATE_PREFIX)) continue;
    for (const dir of [home, `${home}-user-home`]) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (error) { failures.push(cleanupError("remove test fixture", dir, error)); }
    }
  }
  try { fs.rmSync(registry, { recursive: true, force: true }); } catch (error) { failures.push(cleanupError("remove the fixture registry", registry, error)); }
  // Literal keys (FIXTURE_REGISTRY_ENV, OWNER_ENV); fixture-home-cleanup.test.ts pins that teardown clears them.
  delete process.env["OPENRIG_TEST_FIXTURE_REGISTRY"];
  delete process.env["OPENRIG_TEST_FIXTURE_REGISTRY_OWNER"];
  throwCleanupFailures(failures);
}
