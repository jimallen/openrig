import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const trace = fileURLToPath(new URL("../assets/plugins/openrig-core/skills/refocusing/scripts/trace-to-root.py", import.meta.url));
const python = process.env["OPENRIG_TEST_PYTHON"] ?? "/usr/bin/python3";

function runTrace(
  args: string[] | ((root: string) => string[]),
  input: string | ((root: string) => string),
  whoami: string,
  setup?: (root: string) => void,
) {
  const root = mkdtempSync(join(tmpdir(), "openrig-trace-test-"));
  try {
    writeFileSync(join(root, "python3"), '#!/bin/sh\nexec "$OPENRIG_TEST_CHILD_PYTHON" "$@"\n', { mode: 0o700 });
    const rig = join(root, "rig");
    writeFileSync(rig, `#!/bin/sh\nprintf '%s\\n' '${whoami}'\n`);
    chmodSync(rig, 0o755);
    setup?.(root);
    const resolvedArgs = typeof args === "function" ? args(root) : args;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !key.startsWith("OPENRIG_") && !key.startsWith("RIGGED_") && !key.startsWith("PYTHON")));
    return spawnSync("python3", [trace, ...resolvedArgs], {
      cwd: root,
      env: { ...env, PATH: root, HOME: root, OPENRIG_TEST_CHILD_PYTHON: python, OPENRIG_WORKSPACE_ROOT: root, OPENRIG_TOPOLOGY_ROOT: root },
      input: typeof input === "function" ? input(root) : input,
      encoding: "utf8",
      timeout: 10_000,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("refocus trace malformed input", () => {
  it("reports non-object queue evidence as a nonfatal gap", () => {
    const result = runTrace(["--trees", "work", "--work-candidates", "-"], "3", "{}");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("work candidates have an invalid shape");
  });

  it("keeps a null optional collection nonfatal", () => {
    const result = runTrace(["--trees", "work", "--work-candidates", "-"], '{"unknown":null}', "{}");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("WORK — name it");
  });

  it("keeps a single resolved tag nonfatal when its mission is not a string", () => {
    const result = runTrace(["--trees", "work", "--work-candidates", "-"], (root) => JSON.stringify({
      candidates: [{ mission: 7, slice: "s1", kind: "tag", workNodePath: root }],
    }), "{}");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("WORK FROM QUEUE EVIDENCE");
  });

  it("keeps a list mission with a slice nonfatal when listing multiple candidates", () => {
    const result = runTrace(["--trees", "work", "--work-candidates", "-"], JSON.stringify({
      candidates: [{ mission: ["m1"], slice: "s1" }, { mission: "m2" }],
    }), "{}");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Candidates (evidence, not a verdict");
  });

  it("keeps a non-list numeric mission with a slice failing when candidates are listed", () => {
    const result = runTrace(["--trees", "work", "--work-candidates", "-"], JSON.stringify({
      candidates: [{ mission: 7, slice: "s1" }, { mission: "m2" }],
    }), "{}");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("work candidates have an invalid shape");
  });

  it("keeps a non-string resolved work path failing", () => {
    const result = runTrace(["--trees", "work", "--work-candidates", "-"], JSON.stringify({
      candidates: [{ mission: 7, slice: "s1", kind: "tag", workNodePath: 7 }],
    }), "{}");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("work candidates have an invalid shape");
  });

  it("fails when queue evidence has an invalid held value", () => {
    const result = runTrace(["--trees", "work", "--work-candidates", "-"], '{"held":1.5}', "{}");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("work candidates have an invalid shape");
  });

  it("retains the base exit status for a numeric whoami identity", () => {
    const result = runTrace(["--trees", "topology", "--check"], "", '{"identity":{"rigName":5,"sessionName":6}}');
    expect(result.status).toBe(0);
  });

  it("fails when whoami has an invalid identity object", () => {
    const result = runTrace(["--trees", "topology"], "", '{"identity":null}');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("identity");
  });

  it("renders root-level topology and work headings with '.' when start equals root (workspaces-oi4t.23.452)", () => {
    const result = runTrace(
      (root) => ["--trees", "both", "--topology-start", root, "--work-start", root],
      "",
      '{"ok":true,"resolution":null}',
      (root) => {
        writeFileSync(join(root, "LEARNED.md"), "Root learned note.\n");
        writeFileSync(join(root, "SPEC.md"), "---\nintent: root-level work\n---\n");
      },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("### . · LEARNED.md\nRoot learned note.");
    expect(result.stdout).toContain("### . · SPEC.md\nintent: root-level work");
  });
});
