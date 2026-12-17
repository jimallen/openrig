import { nodeSpecLibraryFiles } from "../src/adapters/node-spec-library-files.js";
import { nodePluginDiscoveryFiles } from "../src/adapters/node-plugin-discovery-files.js";
// workspaces-c2w (unit 1b): the guards' remaining domain callers read through the reader they are handed, never a file system of
// their own. Each row hands a caller a spy over the node adapter's reader (it records the paths it opens) or a fake, and checks the
// read went through it: the culture readers (culture-file-guard.ts *With), the recorded-spec judge's spec name (SpecSourceTrust.files),
// the spec library and plugin discovery (their guardedRead option).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import type { GuardedReadOps } from "../src/domain/credential-file.js";
import type { CulturePathIo } from "../src/domain/culture-file-ref.js";
import { checkCultureFileWith, persistedCulturePathWith, readGuardedStartupFileWith, resolveCultureFileWith } from "../src/domain/culture-file-guard.js";
import { judgeSpecSource, type SpecSourceFiles } from "../src/domain/recorded-spec-source-judge.js";
import { SpecLibraryService } from "../src/domain/spec-library-service.js";
import { SpecReviewService } from "../src/domain/spec-review-service.js";
import { PluginDiscoveryService } from "../src/domain/plugin-discovery-service.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { PERMISSIVE_JUDGE_IO } from "./helpers/spec-source-trust.js";

/** The node reader, recording every path it opens. */
function spyReader(): { ops: GuardedReadOps; opened: string[] } {
  const opened: string[] = [];
  return { opened, ops: { ...nodeGuardedReadOps, openNoFollow: (p) => { opened.push(p); return nodeGuardedReadOps.openNoFollow(p); } } };
}

/** A reader that can open nothing (every guarded read is refused as unreadable). */
const REFUSING: GuardedReadOps = { ...nodeGuardedReadOps, openNoFollow: () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); } };

let root: string;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "c2w-callers-"))); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe("workspaces-c2w: the culture readers take their file system as a port", () => {
  it("resolveCultureFileWith records a plain culture_file by the real path its io gives, and the lexical path when io cannot resolve it", () => {
    const io: CulturePathIo = { realpath: (p) => (p === "/rig/C.md" ? "/real/C.md" : (() => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); })()) };
    expect(resolveCultureFileWith(io, "C.md", "/rig", "/specs")).toEqual({ ok: true, absolutePath: "/real/C.md", ownerRoot: "/rig", shipped: false });
    expect(resolveCultureFileWith(io, "gone.md", "/rig", "/specs")).toEqual({ ok: true, absolutePath: "/rig/gone.md", ownerRoot: "/rig", shipped: false });
    expect(persistedCulturePathWith(io, "/rig/C.md")).toBe("/real/C.md");
    expect(persistedCulturePathWith(io, "/rig/x/../gone.md")).toBe("/rig/gone.md");
  });

  it("readGuardedStartupFileWith reads the culture overlay through the reader it is handed", () => {
    const file = nodePath.join(root, "CULTURE.md");
    fs.writeFileSync(file, "# culture\n");
    const spy = spyReader();
    expect(readGuardedStartupFileWith(spy.ops, { path: "CULTURE.md", absolutePath: file })).toBe("# culture\n");
    expect(spy.opened).toEqual([file]);
    expect(() => readGuardedStartupFileWith(REFUSING, { path: "CULTURE.md", absolutePath: file })).toThrow(/culture file "CULTURE\.md" .* is not readable by the daemon/);
  });

  it("checkCultureFileWith judges with the culture wording through its reader", () => {
    const spy = spyReader();
    const checked = checkCultureFileWith(spy.ops, "d", root);
    expect(checked).toMatchObject({ ok: false, reason: "not_regular_file" });
    expect(!checked.ok && checked.message).toMatch(/^culture file "d" /);
    expect(spy.opened).toEqual([root]);
  });
});

describe("workspaces-c2w: the recorded-spec judge reads a spec's name through SpecSourceTrust.files", () => {
  const SPEC = (name: string) => `version: "0.2"\nname: ${name}\npods: []\nedges: []\n`;
  it("the shared-docs folder rule takes the spec's own name from the files port", () => {
    const exact = nodePath.join(root, "shared-docs", "rigs");
    const file = nodePath.join(exact, "project-x", "rig.yaml");
    fs.mkdirSync(nodePath.dirname(file), { recursive: true });
    fs.writeFileSync(file, SPEC("on-disk-name"));
    const asked: string[] = [];
    const filesNaming = (name: string): SpecSourceFiles => ({ realpath: (p) => p, readText: (p) => { asked.push(p); return SPEC(name); }, read: () => { throw new Error("the judge reads the spec's name through readText"); } });
    const judge = (files: SpecSourceFiles) => judgeSpecSource({ specSource: file, use: "read", rigName: "team", seatFolders: [], trust: { files, roots: () => [], exactDepthRoot: () => exact, io: PERMISSIVE_JUDGE_IO } });
    // The folder is named for the spec as the PORT reads it: accepted, though the file on disk names another spec.
    expect(judge(filesNaming("project-x"))).toEqual({ ok: true, readPath: file });
    expect(asked).toEqual([file]);
    // The port names a third spec: the folder serves neither this rig nor that spec.
    const refused = judge(filesNaming("elsewhere"));
    expect(refused).toMatchObject({ ok: false, code: "spec_untrusted" });
    if (!refused.ok) expect(refused.message).toContain("nor its spec's name ('elsewhere')");
  });
});

describe("workspaces-c2w: the spec library and plugin discovery read through their guardedRead option", () => {
  it("the spec library scans specs through the reader it is handed, and lists none when that reader refuses them", () => {
    const specs = nodePath.join(root, "specs");
    fs.mkdirSync(nodePath.join(specs, "rigs", "demo"), { recursive: true });
    const file = nodePath.join(specs, "rigs", "demo", "rig.yaml");
    fs.copyFileSync(nodePath.resolve(import.meta.dirname, "../specs/rigs/launch/kernel/rig.yaml"), file);
    const spy = spyReader();
    const lib = new SpecLibraryService({ files: nodeSpecLibraryFiles, guardedRead: spy.ops, roots: [{ path: specs, sourceType: "builtin" }], specReviewService: new SpecReviewService() });
    lib.scan();
    expect(lib.list({ kind: "rig" }).length).toBe(1);
    expect(spy.opened).toContain(file);
    const refusing = new SpecLibraryService({ files: nodeSpecLibraryFiles, guardedRead: REFUSING, roots: [{ path: specs, sourceType: "builtin" }], specReviewService: new SpecReviewService() });
    refusing.scan();
    expect(refusing.list({ kind: "rig" })).toEqual([]);
  });

  it("plugin discovery reads a plugin manifest through the reader it is handed", () => {
    const dirs = { openrigPluginsDir: nodePath.join(root, "plugins"), claudeCacheDir: nodePath.join(root, "c"), codexCacheDir: nodePath.join(root, "x"), specLibraryDir: nodePath.join(root, "s") };
    for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
    const manifest = nodePath.join(dirs.openrigPluginsDir, "demo-plugin", ".claude-plugin", "plugin.json");
    fs.mkdirSync(nodePath.dirname(manifest), { recursive: true });
    fs.writeFileSync(manifest, JSON.stringify({ name: "demo-plugin", version: "0.1.0" }));
    const spy = spyReader();
    const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: spy.ops, ...dirs, warn: () => { return; } });
    expect(service.listPlugins().map((p) => p.id)).toEqual(["demo-plugin"]);
    expect(spy.opened).toContain(manifest);
  });
});
