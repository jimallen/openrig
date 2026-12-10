import { spawnSync } from "node:child_process";
import { isInheritedTestSelector } from "./hermetic-env-policy.js";

// A fresh Node process keeps the native process.env and gives its workers and children the same filtered environment.
if (Object.keys(process.env).some(isInheritedTestSelector)) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !isInheritedTestSelector(key)));
  const child = spawnSync(process.execPath, [...process.execArgv, ...process.argv.slice(1)], { env, stdio: "inherit" });
  if (child.error) {
    console.error(`Cannot start hermetic Vitest: ${child.error.message}`);
    process.exit(1);
  }
  process.exit(child.status ?? 1);
}

// Non-isolated Vitest workers retain module state across files; their fixture home must last until global teardown.
if (process.argv.includes("--no-isolate")) process.env["OPENRIG_TEST_VITEST_NO_ISOLATE"] = "1";
