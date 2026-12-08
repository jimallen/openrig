import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { MirrorDriftSafeResult } from "../domain/skill/skill-mirror-drift.js";

const execFileAsync = promisify(execFile);

// Four levels up from packages/daemon/{src,dist}/adapters/ is the repo root in a source checkout. In the
// published package this file sits at @openrig/cli/daemon/dist/adapters/, so the same walk lands in
// node_modules/@openrig/, where there is no mirror to check.
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const MIRROR_SCRIPT = "scripts/mirror-skills.mjs";

export async function checkMirrorDriftSafe(repoRoot: string = REPO_ROOT): Promise<MirrorDriftSafeResult> {
  const scriptPath = resolve(repoRoot, MIRROR_SCRIPT);
  if (!existsSync(scriptPath)) {
    return {
      ok: true,
      skipped: true,
      reason: `Mirror drift check skipped: no ${MIRROR_SCRIPT} under ${repoRoot}; it runs only in an OpenRig source checkout`,
    };
  }
  const sourceDir = resolve(repoRoot, "packages/daemon/specs/agents/shared/skills");
  const targetDir = resolve(repoRoot, "skills/_canonical");
  if (!existsSync(sourceDir)) {
    return { ok: false, reason: `Mirror source not found: ${sourceDir}` };
  }
  if (!existsSync(targetDir)) {
    return { ok: false, reason: `Mirror target not found: ${targetDir}` };
  }

  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "import { pathToFileURL } from 'node:url'; const m = await import(pathToFileURL(process.argv[2]).href); process.stdout.write(JSON.stringify(m.checkModeAbsolute(process.argv[3], process.argv[4])));",
        "--",
        "mirror-drift-check",
        scriptPath,
        sourceDir,
        targetDir,
      ],
      { encoding: "utf8" },
    );
    const result = JSON.parse(stdout) as { stale: boolean; changes: string[] };
    return { ok: true, skipped: false, stale: result.stale, changes: result.changes };
  } catch (err) {
    return { ok: false, reason: `Mirror drift check failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
