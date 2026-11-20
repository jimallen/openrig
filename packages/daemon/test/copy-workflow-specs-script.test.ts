// workspaces-ny5: scripts/copy-workflow-specs.mjs replaces <package>/dist/builtins/workflow-specs. It must find that folder from
// its own location, never from the working directory it is run in (it recursively deletes what it finds).
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../scripts/copy-workflow-specs.mjs", import.meta.url));

describe("copy-workflow-specs (workspaces-ny5)", () => {
  let root = "";
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = ""; });

  it("replaces its own package's dist folder and leaves the working directory's alone", () => {
    root = mkdtempSync(join(tmpdir(), "ny5-copy-specs-"));
    // a copy of the package layout: <pkg>/scripts/<script>, <pkg>/src/builtins/workflow-specs/a.yaml
    const pkg = join(root, "pkg");
    mkdirSync(join(pkg, "scripts"), { recursive: true });
    copyFileSync(SCRIPT, join(pkg, "scripts", "copy-workflow-specs.mjs"));
    mkdirSync(join(pkg, "src", "builtins", "workflow-specs"), { recursive: true });
    writeFileSync(join(pkg, "src", "builtins", "workflow-specs", "a.yaml"), "name: a\n");
    // another directory that happens to hold the same relative folder: the script is run from here
    const elsewhere = join(root, "elsewhere");
    mkdirSync(join(elsewhere, "dist", "builtins", "workflow-specs"), { recursive: true });
    writeFileSync(join(elsewhere, "dist", "builtins", "workflow-specs", "keep.yaml"), "not this package's\n");

    execFileSync(process.execPath, [join(pkg, "scripts", "copy-workflow-specs.mjs")], { cwd: elsewhere, stdio: "pipe" });

    expect(readFileSync(join(elsewhere, "dist", "builtins", "workflow-specs", "keep.yaml"), "utf8")).toBe("not this package's\n");
    expect(existsSync(join(pkg, "dist", "builtins", "workflow-specs", "a.yaml")), "the package's own dist got the spec").toBe(true);
  });
});
