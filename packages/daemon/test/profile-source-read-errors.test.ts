import { createNodeProfileSourceShelf } from "../src/adapters/node-profile-source-shelf.js";
import { createLibraryProfileSource } from "../src/adapters/library-profile-source.js";
import { createNodeContextPackShelf } from "../src/adapters/node-context-pack-shelf.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, chmodSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { makeProfileReadFile, SourceAbsentError, SourceResolutionError } from "../src/domain/context-packs/profile-source-resolver.js";
/** Library atoms through the node context-pack shelf (as the daemon wires it), tree atoms through the node profile shelf. */
const nodeSources = () => ({ library: createLibraryProfileSource(createNodeContextPackShelf()), tree: createNodeProfileSourceShelf() });
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "openrig-source-errors-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });
function read(ref: string) { return makeProfileReadFile({ sources: nodeSources(), packDir: root, roots: {} })(ref); }
it("reports a directory source as unreadable rather than a dangling symlink", () => {
  mkdirSync(join(root, "notes.md"));
  expect(() => read("notes.md")).toThrow(/is unreadable/);
  expect(() => read("notes.md")).toThrow(SourceResolutionError);
  expect(() => read("notes.md")).not.toThrow(SourceAbsentError);
  try { read("notes.md"); } catch (error) { expect(String(error)).not.toContain("DANGLING"); }
});
it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("reports an unreadable regular source without claiming its target is missing", () => {
  writeFileSync(join(root, "notes.md"), "protected source"); chmodSync(join(root, "notes.md"), 0);
  expect(() => read("notes.md")).toThrow(/is unreadable/);
});
it.skipIf(process.platform === "win32")("reports a looping symlink as unreadable rather than absent target", () => {
  symlinkSync("notes.md", join(root, "notes.md"));
  expect(() => read("notes.md")).toThrow(/is unreadable/);
  expect(() => read("notes.md")).toThrow(SourceResolutionError);
  expect(() => read("notes.md")).not.toThrow(SourceAbsentError);
});
it.skipIf(process.platform === "win32")("keeps the precise dangling-link diagnosis for an absent target", () => {
  symlinkSync("missing.md", join(root, "notes.md"));
  expect(() => read("notes.md")).toThrow(/is a DANGLING symlink/);
});
