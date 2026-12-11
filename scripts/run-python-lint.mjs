import { spawnSync } from "node:child_process";
import { preparePythonLint } from "./python-lint-env.mjs";

const explicitSetup = process.argv.includes("--setup");
const { env } = preparePythonLint({ explicitSetup });
if (!explicitSetup) {
  const result = spawnSync(process.execPath, ["scripts/lint-python.mjs"], { stdio: "inherit", env });
  process.exit(result.status ?? 1);
}
