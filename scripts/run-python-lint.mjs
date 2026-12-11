import { spawnSync } from "node:child_process";
import { preparePythonLint } from "./python-lint-env.mjs";

const { env } = preparePythonLint();
if (!process.argv.includes("--setup")) {
  const result = spawnSync(process.execPath, ["scripts/lint-python.mjs"], { stdio: "inherit", env });
  process.exit(result.status ?? 1);
}
