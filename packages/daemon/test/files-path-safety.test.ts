// UI Enhancement Pack v0 — path-safety helper tests.
//
// Pins the load-bearing fail-closed semantics of the file allowlist:
//   - root_unknown rejection
//   - .. escape rejection at the segment boundary (not substring)
//   - absolute-path-as-relative-path rejection
//   - symlink-escaping-root rejection (realpath check)
//   - filename containing ".." substring (e.g., foo..bar) does NOT
//     reject — only literal `..` segments do
//   - the base case (path = "") resolves to the root itself
//
// Pure unit tests — no Hono app, no daemon wiring.

import type { PathResolution } from "../src/domain/files/files-ports.js";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FilePathSafetyError,
  decodeAllowlist,
  PathSafety,
  NO_PROTECTED_PATHS,
} from "../src/domain/files/path-safety.js";

const reader = createNodeFileIo().reader;

describe("UI Enhancement Pack v0 — decodeAllowlist", () => {
  it("returns empty list for an empty string", () => {
    expect(decodeAllowlist("", reader)).toEqual([]);
  });

  it("parses comma-separated name:path pairs", () => {
    const list = decodeAllowlist("workspace:/abs/path1, openrig-hub: /abs/path2", reader);
    expect(list).toHaveLength(2);
    expect(list[0]?.name).toBe("workspace");
    expect(list[1]?.name).toBe("openrig-hub");
  });

  it("ignores pairs with no colon, empty name, or non-absolute path", () => {
    const list = decodeAllowlist("no-colon-here, :missing-name, name:relative-path, ok:/abs/ok", reader);
    expect(list.map((r) => r.name)).toEqual(["ok"]);
  });

  it("dedupes by name (last wins)", () => {
    const list = decodeAllowlist("x:/path/a, x:/path/b", reader);
    expect(list).toHaveLength(1);
    expect(list[0]?.canonicalPath).toContain("/path/b");
  });
});

describe("UI Enhancement Pack v0 — resolveAllowedPath", () => {
  let tempDir: string;
  let allowlist: { name: string; canonicalPath: string }[];

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "files-safety-"));
    mkdirSync(join(tempDir, "workspace", "subdir"), { recursive: true });
    writeFileSync(join(tempDir, "workspace", "STEERING.md"), "# steering");
    writeFileSync(join(tempDir, "workspace", "subdir", "nested.md"), "# nested");
    // Outside-root file for symlink-escape test.
    mkdirSync(join(tempDir, "outside-root"), { recursive: true });
    writeFileSync(join(tempDir, "outside-root", "secret.txt"), "secret");
    // Canonicalize via realpath to match macOS /var → /private/var
    // resolution; production code does the same in decodeAllowlist.
    allowlist = [{ name: "workspace", canonicalPath: realpathSync(join(tempDir, "workspace")) }];
  });

  afterEach(() => rmSync(tempDir, { recursive: true, force: true }));

  it("resolves a relative path inside the root", () => {
    const resolved = new PathSafety(allowlist, reader, NO_PROTECTED_PATHS).resolvePath("workspace", "STEERING.md");
    expect(resolved).toBe(realpathSync(join(tempDir, "workspace", "STEERING.md")));
  });

  it("resolves '' (empty path) to the root itself", () => {
    expect(new PathSafety(allowlist, reader, NO_PROTECTED_PATHS).resolvePath("workspace", "")).toBe(realpathSync(join(tempDir, "workspace")));
  });

  it("rejects unknown root with code 'root_unknown'", () => {
    expect(() => new PathSafety(allowlist, reader, NO_PROTECTED_PATHS).resolvePath("not-allowlisted", "any.md"))
      .toThrowError(/allowlist root 'not-allowlisted' is not configured/);
    try { new PathSafety(allowlist, reader, NO_PROTECTED_PATHS).resolvePath("not-allowlisted", "any.md"); }
    catch (e) { expect((e as FilePathSafetyError).code).toBe("root_unknown"); }
  });

  it("rejects '..' segment with code 'path_escape'", () => {
    expect(() => new PathSafety(allowlist, reader, NO_PROTECTED_PATHS).resolvePath("workspace", "../outside-root/secret.txt"))
      .toThrowError(/contains a '\.\.' segment/);
    try { new PathSafety(allowlist, reader, NO_PROTECTED_PATHS).resolvePath("workspace", "../outside-root/secret.txt"); }
    catch (e) { expect((e as FilePathSafetyError).code).toBe("path_escape"); }
  });

  it("does NOT reject filenames containing '..' as a substring (e.g., foo..bar)", () => {
    writeFileSync(join(tempDir, "workspace", "foo..bar.md"), "ok");
    const resolved = new PathSafety(allowlist, reader, NO_PROTECTED_PATHS).resolvePath("workspace", "foo..bar.md");
    expect(resolved).toBe(realpathSync(join(tempDir, "workspace", "foo..bar.md")));
  });

  it("rejects an absolute path passed as relative", () => {
    expect(() => new PathSafety(allowlist, reader, NO_PROTECTED_PATHS).resolvePath("workspace", "/etc/passwd"))
      .toThrowError(/must not be absolute/);
    try { new PathSafety(allowlist, reader, NO_PROTECTED_PATHS).resolvePath("workspace", "/etc/passwd"); }
    catch (e) { expect((e as FilePathSafetyError).code).toBe("path_invalid"); }
  });

  it("rejects symlink whose realpath escapes the root", () => {
    // Create a symlink inside the workspace pointing OUTSIDE the root.
    symlinkSync(join(tempDir, "outside-root", "secret.txt"), join(tempDir, "workspace", "escape-link"));
    expect(() => new PathSafety(allowlist, reader, NO_PROTECTED_PATHS).resolvePath("workspace", "escape-link"))
      .toThrowError(/falls outside allowlist root/);
    try { new PathSafety(allowlist, reader, NO_PROTECTED_PATHS).resolvePath("workspace", "escape-link"); }
    catch (e) { expect((e as FilePathSafetyError).code).toBe("path_escape"); }
  });

  it("does NOT match a sibling path with the same prefix (path.sep boundary)", () => {
    // Allowlist root is ".../workspace"; a sibling ".../workspace-other"
    // should NOT be reachable by passing path = "" or any relative path.
    mkdirSync(join(tempDir, "workspace-other"), { recursive: true });
    writeFileSync(join(tempDir, "workspace-other", "leak.md"), "leak");
    // The file resolves cleanly inside the right root if the path
    // is relative to it; the wrong-root attack doesn't even get
    // expressed without a mismatched root, so the test verifies the
    // root-name mismatch instead.
    expect(() => new PathSafety(allowlist, reader, NO_PROTECTED_PATHS).resolvePath("workspace-other", "leak.md"))
      .toThrowError(/'workspace-other' is not configured/);
  });
});

describe("UI Enhancement Pack v0 — resolveAllowedFile / resolveAllowedDirectory", () => {
  let tempDir: string;
  let allowlist: { name: string; canonicalPath: string }[];

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "files-safety-typed-"));
    mkdirSync(join(tempDir, "ws", "dir-only"), { recursive: true });
    writeFileSync(join(tempDir, "ws", "real.md"), "hi");
    allowlist = [{ name: "ws", canonicalPath: realpathSync(join(tempDir, "ws")) }];
  });

  afterEach(() => rmSync(tempDir, { recursive: true, force: true }));

  it("resolveAllowedFile on a real file returns the absolute path", () => {
    expect(new PathSafety(allowlist, reader, NO_PROTECTED_PATHS).resolveFile("ws", "real.md")).toBe(realpathSync(join(tempDir, "ws", "real.md")));
  });

  it("resolveAllowedFile on a directory rejects with 'not_a_file'", () => {
    expect(() => new PathSafety(allowlist, reader, NO_PROTECTED_PATHS).resolveFile("ws", "dir-only")).toThrow(expect.objectContaining({ code: "not_a_file" }));
  });

  it("resolveAllowedFile on a missing path rejects with 'stat_failed'", () => {
    expect(() => new PathSafety(allowlist, reader, NO_PROTECTED_PATHS).resolveFile("ws", "ghost.md")).toThrow(expect.objectContaining({ code: "stat_failed" }));
  });

  it("resolveAllowedDirectory on a real directory returns the absolute path", () => {
    expect(new PathSafety(allowlist, reader, NO_PROTECTED_PATHS).resolveDirectory("ws", "dir-only")).toBe(realpathSync(join(tempDir, "ws", "dir-only")));
  });

  it("resolveAllowedDirectory on a file rejects with 'not_a_directory'", () => {
    expect(() => new PathSafety(allowlist, reader, NO_PROTECTED_PATHS).resolveDirectory("ws", "real.md")).toThrow(expect.objectContaining({ code: "not_a_directory" }));
  });
});

// verify-sec2 F001: the behaviour the static pin stands for. A path whose facts are unreadable is refused as stat_failed, never accepted
// as a file or a directory, by both convenience resolvers.
describe("an unreadable path is refused as stat_failed by resolveAllowedFile and resolveAllowedDirectory", () => {
  const allowlist = [{ name: "ws", canonicalPath: "/ws" }];
  const unreadableResolution: PathResolution = {
    realPath: (p) => p,
    facts: () => ({ kind: "unreadable", message: "EACCES: permission denied", absent: false, code: "EACCES" }),
  };
  it.each([
    ["file", () => new PathSafety(allowlist, unreadableResolution, NO_PROTECTED_PATHS).resolveFile("ws", "a.md")],
    ["directory", () => new PathSafety(allowlist, unreadableResolution, NO_PROTECTED_PATHS).resolveDirectory("ws", "sub")],
  ])("a %s", (_kind, resolve) => {
    expect(resolve).toThrowError(expect.objectContaining({ code: "stat_failed" }));
  });
});
