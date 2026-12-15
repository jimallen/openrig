// workspaces-q0ygw.9a: run by q0ygw9-git-read-confinement.test.ts under `node --permission`, with fs-read granted only to the
// code and the workspace root and no child-process permission. Prints one JSON line per argv: the result or the error code.
// `--control-spawn` and `--control-outside` instead attempt a spawn or an outside read, to prove the instrument refuses both.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { runConfinedGitRead } from "../../src/adapters/confined-repository-files.js";
import { GitReadError } from "../../src/domain/code-mode-exec/git-read/git-objects.js";

const [mode = "", root = "", payload = "[]"] = process.argv.slice(2);
if (mode === "--control-spawn") {
  try {
    execFileSync("/bin/true");
    console.log(JSON.stringify({ control: "spawned" }));
  } catch (error) {
    console.log(JSON.stringify({ control: error instanceof Error && "code" in error ? String(error.code) : "error" }));
  }
} else if (mode === "--control-outside") {
  try {
    readFileSync(payload, "utf8");
    console.log(JSON.stringify({ control: "read" }));
  } catch (error) {
    console.log(JSON.stringify({ control: error instanceof Error && "code" in error ? String(error.code) : "error" }));
  }
} else {
  const calls: unknown = JSON.parse(payload);
  if (!Array.isArray(calls)) throw new Error("payload must be an array of argv arrays");
  for (const argv of calls) {
    if (!Array.isArray(argv) || !argv.every((arg) => typeof arg === "string")) throw new Error("argv must be strings");
    try {
      const result = runConfinedGitRead(root, argv.map(String));
      console.log(JSON.stringify({ argv, exitCode: result.exitCode, stdout: result.stdout }));
    } catch (error) {
      const code = error instanceof GitReadError ? error.code : `foreign:${error instanceof Error && "code" in error ? String(error.code) : String(error)}`;
      console.log(JSON.stringify({ argv, error: code, message: error instanceof Error ? error.message : "" }));
    }
  }
}
