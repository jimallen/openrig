import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const trace = fileURLToPath(new URL("../assets/plugins/openrig-core/skills/refocusing/scripts/trace-to-root.py", import.meta.url));
const compose = fileURLToPath(new URL("../assets/plugins/openrig-core/skills/openrig-operating-model/scripts/compose.py", import.meta.url));
const python = process.env["OPENRIG_TEST_PYTHON"] ?? "/usr/bin/python3";

describe("Python CLI rig command compatibility", () => {
  it("preserves the missing resolver reason", () => {
    const root = mkdtempSync(join(tmpdir(), "rig-missing-"));
    try {
      writeFileSync(join(root, "python3"), '#!/bin/sh\nexec "$OPENRIG_TEST_CHILD_PYTHON" "$@"\n', { mode: 0o700 });
      const result = spawnSync("python3", [trace, "--trees", "work", "--work-start", root], {
        cwd: root, env: { PATH: root, HOME: root, OPENRIG_WORKSPACE_ROOT: root, OPENRIG_TEST_CHILD_PYTHON: python }, encoding: "utf8", timeout: 10_000,
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("resolver command could not start: [Errno 2] No such file or directory: 'rig'");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("executes the named rig symlink in both scripts and both trace queries", () => {
    const root = mkdtempSync(join(tmpdir(), "rig-symlink-"));
    try {
      const calls = join(root, "calls");
      const target = join(root, "dispatcher");
      writeFileSync(join(root, "python3"), '#!/bin/sh\nexec "$OPENRIG_TEST_CHILD_PYTHON" "$@"\n', { mode: 0o700 });
      writeFileSync(target, `#!/bin/sh\ncase "$0" in */rig) ;; *) exit 91;; esac\nprintf '%s\\n' "$*" >> "$CALLS"\ncase "$1 $2" in\n  'scope resolve-notes') printf '%s' '{"ok":true,"resolution":null}' ;;\n  'config get') printf '%s' "$ROOT" ;;\n  'whoami --json') printf '%s' '{}' ;;\nesac\n`, { mode: 0o700 });
      symlinkSync(target, join(root, "rig"));
      writeFileSync(join(root, "SPEC.md"), "---\nintent: fixture\n---\n");
      const env = { PATH: root, HOME: root, CALLS: calls, ROOT: root, OPENRIG_WORKSPACE_ROOT: root, OPENRIG_TEST_CHILD_PYTHON: python };
      const traced = spawnSync("python3", [trace, "--trees", "work", "--work-start", root, "--check"], { cwd: root, env, encoding: "utf8", timeout: 10_000 });
      expect(traced.status, traced.stdout + traced.stderr).toBe(0);
      expect(traced.stdout).not.toContain("NOTES RESOLUTION GAP");
      const topology = spawnSync("python3", [trace, "--trees", "topology"], { cwd: root, env: { ...env, OPENRIG_TOPOLOGY_ROOT: root }, encoding: "utf8", timeout: 10_000 });
      expect(topology.status, topology.stderr).toBe(0);
      const composed = spawnSync("python3", [compose, "roots"], { cwd: root, env: { PATH: root, HOME: root, CALLS: calls, ROOT: root, OPENRIG_TEST_CHILD_PYTHON: python }, encoding: "utf8", timeout: 10_000 });
      expect(composed.status, composed.stderr).toBe(0);
      expect(composed.stdout).toContain(root);
      const observed = readFileSync(calls, "utf8");
      expect(observed).toContain("whoami --json");
      expect(observed).toContain("scope resolve-notes");
      expect(observed).toContain("config get workspace.root");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
