// workspaces-vhux (P1): a path that does not exist yet is judged by the realpath of its nearest existing ancestor, never by the unresolved path.
//
// Fixture (verify-sec's reproduction at release-7 54594faf7): `allowed/linked` is a directory symlink to `outside/`. Before the fix,
// resolveAllowedPath fell back to the lexical candidate for a missing leaf, so `linked/new-leaf.md` passed the root-prefix check, and the real
// FileWriteService.createAtomic wrote the leaf into `outside/`.
//
// The service tests below drive the real FileWriteService (no fake) over real directories.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FilePathSafetyError, PathSafety, NO_PROTECTED_PATHS } from "../src/domain/files/path-safety.js";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { FileWriteError, FileWriteService } from "../src/domain/files/file-write-service.js";
import { systemClock } from "../src/adapters/system-clock.js";

describe("a missing path is judged by its nearest existing ancestor's realpath", () => {
  const io = createNodeFileIo();
  let tempDir: string;
  let allowed: string;
  let outside: string;
  let allowlist: { name: string; canonicalPath: string }[];

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "files-missing-leaf-"));
    mkdirSync(join(tempDir, "allowed", "inner"), { recursive: true });
    mkdirSync(join(tempDir, "outside"), { recursive: true });
    allowed = realpathSync(join(tempDir, "allowed"));
    outside = realpathSync(join(tempDir, "outside"));
    symlinkSync(outside, join(allowed, "linked"));
    symlinkSync(join(allowed, "inner"), join(allowed, "inner-link"));
    allowlist = [{ name: "ws", canonicalPath: allowed }];
  });

  afterEach(() => { rmSync(tempDir, { recursive: true, force: true }); });

  const escape = (relative: string): FilePathSafetyError | undefined => {
    try { new PathSafety(allowlist, io.reader, NO_PROTECTED_PATHS).resolvePath("ws", relative); } catch (e) { return e instanceof FilePathSafetyError ? e : undefined; }
    return undefined;
  };

  it("rejects a missing leaf under a directory symlink that points outside the root", () => {
    const error = escape("linked/new-leaf.md");
    expect(error?.code).toBe("path_escape");
    expect(error?.message).toContain(join(outside, "new-leaf.md"));
  });

  it("rejects a missing nested path whose first existing ancestor is the outside symlink", () => {
    expect(escape("linked/a/b/new-leaf.md")?.code).toBe("path_escape");
  });

  it("answers a missing leaf under a real directory with that directory's realpath plus the missing tail", () => {
    expect(new PathSafety(allowlist, io.reader, NO_PROTECTED_PATHS).resolvePath("ws", "inner/new-leaf.md")).toBe(join(allowed, "inner", "new-leaf.md"));
    expect(new PathSafety(allowlist, io.reader, NO_PROTECTED_PATHS).resolvePath("ws", "inner/a/b/new-leaf.md")).toBe(join(allowed, "inner", "a", "b", "new-leaf.md"));
  });

  it("answers a missing leaf under a symlink that points inside the root with the symlink's target, not the link", () => {
    expect(new PathSafety(allowlist, io.reader, NO_PROTECTED_PATHS).resolvePath("ws", "inner-link/new-leaf.md")).toBe(join(allowed, "inner", "new-leaf.md"));
  });

  it("still answers the root itself and an existing file by their realpaths", () => {
    writeFileSync(join(allowed, "inner", "present.md"), "x");
    expect(new PathSafety(allowlist, io.reader, NO_PROTECTED_PATHS).resolvePath("ws", "")).toBe(allowed);
    expect(new PathSafety(allowlist, io.reader, NO_PROTECTED_PATHS).resolvePath("ws", "inner/present.md")).toBe(join(allowed, "inner", "present.md"));
  });

  it("a missing leaf in the root itself is allowed", () => {
    expect(new PathSafety(allowlist, io.reader, NO_PROTECTED_PATHS).resolvePath("ws", "new-leaf.md")).toBe(join(allowed, "new-leaf.md"));
  });

  describe("through the real FileWriteService", () => {
    const service = (): FileWriteService => new FileWriteService({ pathSafety: new PathSafety(allowlist, io.reader, NO_PROTECTED_PATHS), io, auditFilePath: join(tempDir, "audit.jsonl"), clock: systemClock });
    const request = (path: string) => ({ rootName: "ws", path, content: "private outside sentinel\n", actor: "test" });

    it("createAtomic refuses a missing leaf under the outside symlink and writes nothing outside the root", () => {
      expect(() => service().createAtomic(request("linked/new-leaf.md"))).toThrow(expect.objectContaining({ code: "path_escape" }));
      expect(existsSync(join(outside, "new-leaf.md"))).toBe(false);
      expect(readdirSync(outside)).toEqual([]);
      expect(existsSync(join(tempDir, "audit.jsonl")), "a refused create leaves no audit row").toBe(false);
    });

    it("createAtomic creates a missing leaf under a real directory and under an inside symlink, at the real location", () => {
      const direct = service().createAtomic(request("inner/created.md"));
      expect(direct.absolutePath).toBe(join(allowed, "inner", "created.md"));
      expect(readFileSync(direct.absolutePath, "utf8")).toBe("private outside sentinel\n");
      const viaLink = service().createAtomic(request("inner-link/via-link.md"));
      expect(viaLink.absolutePath).toBe(join(allowed, "inner", "via-link.md"));
      expect(readdirSync(join(allowed, "inner")).sort()).toEqual(["created.md", "via-link.md"]);
    });

    it("createAtomic over a dangling symlink that points outside creates nothing outside (the link entry already exists, so the create refuses)", () => {
      symlinkSync(join(outside, "dangling-target.md"), join(allowed, "dangling"));
      expect(() => service().createAtomic(request("dangling"))).toThrow(FileWriteError);
      expect(existsSync(join(outside, "dangling-target.md"))).toBe(false);
      expect(readdirSync(outside)).toEqual([]);
    });

    it("createAtomic still refuses an existing target", () => {
      writeFileSync(join(allowed, "inner", "taken.md"), "kept");
      expect(() => service().createAtomic(request("inner/taken.md"))).toThrow(expect.objectContaining({ code: "target_exists" }));
      expect(readFileSync(join(allowed, "inner", "taken.md"), "utf8")).toBe("kept");
    });

    it("writeAtomic over a missing leaf under the outside symlink is refused for containment, before any stat", () => {
      expect(() => service().writeAtomic({ ...request("linked/new-leaf.md"), expectedMtime: "x", expectedContentHash: "y" }))
        .toThrow(expect.objectContaining({ code: "path_escape" }));
      expect(existsSync(join(outside, "new-leaf.md"))).toBe(false);
    });

    it("the error is a FilePathSafetyError, not a FileWriteError", () => {
      let caught: unknown;
      try { service().createAtomic(request("linked/new-leaf.md")); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(FilePathSafetyError);
      expect(caught).not.toBeInstanceOf(FileWriteError);
    });
  });
});
