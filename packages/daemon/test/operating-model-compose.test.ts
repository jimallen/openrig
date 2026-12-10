import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const compose = fileURLToPath(new URL("../assets/plugins/openrig-core/skills/openrig-operating-model/scripts/compose.py", import.meta.url));
const python = process.env["OPENRIG_TEST_PYTHON"] ?? "/usr/bin/python3";

function runCompose(frontmatter: string) {
  const root = mkdtempSync(join(tmpdir(), "openrig-compose-test-"));
  try {
    writeFileSync(join(root, "python3"), '#!/bin/sh\nexec "$OPENRIG_TEST_CHILD_PYTHON" "$@"\n', { mode: 0o700 });
    writeFileSync(join(root, "SPEC.md"), `---\n${frontmatter}\n---\n`);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !key.startsWith("OPENRIG_") && !key.startsWith("RIGGED_") && !key.startsWith("PYTHON")));
    return spawnSync("python3", [compose, "up", root, "--name", "SPEC.md", "--field", "intent", "--root", root], {
      encoding: "utf8",
      env: { ...env, PATH: root, HOME: root, OPENRIG_TEST_CHILD_PYTHON: python },
      timeout: 10_000,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("operating model compose CLI", () => {
  it("renders normal intent and status", () => {
    const result = runCompose("intent: ship the thing\nstatus: active");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("ship the thing");
    expect(result.stdout).toContain("status: active");
  });

  it("reports an impossible YAML date without aborting the composition", () => {
    const result = runCompose("intent: ship the thing\nupdated: 2026-13-40");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("frontmatter did not parse (ValueError)");
  });

  it.each(["on: pull_request", "yes: true", "2: two", "2026-01-02: date"])(
    "retains named fields with a non-string YAML key (%s)", (key) => {
      const result = runCompose(`intent: ship the thing\nstatus: active\ndepends: [other]\n${key}`);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("ship the thing");
      expect(result.stdout).toContain("status: active");
      expect(result.stdout).toContain("depends:");
      expect(result.stdout).toContain("other");
    },
  );

  it.each(["- a\n- b", "a string"])("rejects a non-mapping frontmatter (%s)", (value) => {
    const result = runCompose(value);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("frontmatter must be a mapping");
  });
});
