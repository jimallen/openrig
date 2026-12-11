import { spawnSync } from "node:child_process";
import { constants as osConstants } from "node:os";
import { isInheritedTestSelector } from "./hermetic-env-policy.js";

// A fresh Node process keeps the native process.env and gives its workers and children the same filtered environment.
const inheritedSelectors = Object.keys(process.env).filter(isInheritedTestSelector);
if (inheritedSelectors.length) {
  if (process.env["OPENRIG_TEST_HERMETIC_RELAUNCHED"] !== undefined) {
    throw new Error(`Test environment selectors re-added after filtering: ${inheritedSelectors.join(", ")}`);
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !isInheritedTestSelector(key)));
  env["OPENRIG_TEST_HERMETIC_RELAUNCHED"] = "1";
  const child = spawnSync(process.execPath, [...process.execArgv, ...process.argv.slice(1)], { env, stdio: "inherit" });
  if (child.error) {
    console.error(`Cannot start hermetic Vitest: ${child.error.message}`);
    process.exit(1);
  }
  if (child.signal) {
    if (!Object.hasOwn(osConstants.signals, child.signal)) process.exit(1);
    process.exit(128 + osConstants.signals[child.signal]);
  }
  process.exit(child.status ?? 1);
}

// Nested Vitest invocations need their own independent one-relaunch allowance.
delete process.env["OPENRIG_TEST_HERMETIC_RELAUNCHED"];
