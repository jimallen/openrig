import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EdgWorkingDirectory } from "../src/adapters/edg-working-directory.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("working directory confinement", () => {
  it("accepts the invocation directory and a child", () => {
    const root = mkdtempSync(join(tmpdir(), "edg-cwd-")); roots.push(root);
    mkdirSync(join(root, "sub"));
    const adapter = new EdgWorkingDirectory(root);
    expect(adapter.confine(undefined)).toEqual({ ok: true, cwd: realpathSync(root) });
    expect(adapter.confine("sub")).toEqual({ ok: true, cwd: realpathSync(join(root, "sub")) });
  });
  it("refuses absolute and parent paths and symlinks outside the invocation root", () => {
    const root = mkdtempSync(join(tmpdir(), "edg-cwd-")); roots.push(root);
    const outside = mkdtempSync(join(tmpdir(), "edg-outside-")); roots.push(outside);
    symlinkSync(outside, join(root, "link"));
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "file"), "not a directory");
    const adapter = new EdgWorkingDirectory(root);
    for (const input of ["", outside, join(root, "sub"), "../outside", "sub/../sub", "link/../sub", "link", "file", "missing", "\0"]) {
      expect(adapter.confine(input).ok, input).toBe(false);
    }
  });
});
