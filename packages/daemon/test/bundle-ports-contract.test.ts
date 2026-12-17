// workspaces-egy6.1 S1 (build-arch R1, R3, R4, R5): the bundle context's ports.
//  - R5: one contract suite, run over the in-memory fake AND the node adapters, so the fake the domain rules are driven with cannot drift.
//  - R1: the three identity answers, each driving the resolver's cleanup rule through the fake.
//  - R3: every archive entry type reaches the domain as an ArchiveEntryKind, and the refusal labels are byte-identical.
//  - R4: the domain sorts; a reader that lists backwards still gives an archive store sorted entries.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { BundleArchive, unsafeArchiveEntryReason } from "../src/domain/bundle/bundle-archive.js";
import { PodBundleInstaller, PodBundleSourceResolver } from "../src/domain/bundle/bundle-source-resolver.js";
import type { BundleArchiveStore, BundleFileReader, BundleFileWriter } from "../src/domain/bundle/bundle-ports.js";
import { NodeBundleArchiveStore, archiveEntryKind } from "../src/adapters/node-bundle-archive.js";
import { NodeBundleFileReader, NodeBundleFileWriter } from "../src/adapters/node-bundle-files.js";
import { FakeBundleFs } from "./helpers/fake-bundle-fs.js";
import { inspectBundleBehaviour } from "../src/domain/bundle/bundle-behaviour-inspect.js";
import { vendorProjectDir } from "../src/domain/bundle/bundle-carried-project.js";
import { productionVendoredReadDeps } from "../src/adapters/node-guarded-file-reader.js";
import { bundleIo } from "./helpers/bundle-io.js";
import { systemClock } from "../src/adapters/system-clock.js";

interface Harness {
  put(path: string, content: string): void;
  readonly reader: BundleFileReader;
  readonly writer: BundleFileWriter;
  readonly store: BundleArchiveStore;
  readonly root: string;
  link(at: string, target: string): void;
  dispose(): void;
}

function fakeHarness(): Harness {
  const fake = new FakeBundleFs();
  fake.ensureDirectory("/w");
  return { put: (p, c) => { fake.seed(p, c); }, reader: fake, writer: fake, store: fake, root: "/w", link: (at, target) => { fake.addLink(at, target); }, dispose: () => undefined };
}

function nodeHarness(): Harness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bpc-"));
  const reader = new NodeBundleFileReader();
  const writer = new NodeBundleFileWriter();
  return {
    put: (p, c) => { writer.ensureDirectory(path.dirname(p)); writer.writeFile(p, c); },
    reader, writer, store: new NodeBundleArchiveStore(), root,
    link: (at, target) => { fs.symlinkSync(target, at); },
    // Only the directory this harness made itself is removed.
    dispose: () => { fs.rmSync(root, { recursive: true, force: true }); },
  };
}

describe.each([["the in-memory fake", fakeHarness], ["the node adapters", nodeHarness]])("the bundle ports' invariants hold for %s", (_name, make) => {
  const open: Harness[] = [];
  const harness = (): Harness => { const h = make(); open.push(h); return h; };
  afterEach(() => { for (const h of open.splice(0)) h.dispose(); });

  it("identityOf answers the three shapes: a directory with a stable id, absent, and not-a-directory (a file, and a link to a directory)", () => {
    const h = harness();
    const dirA = `${h.root}/a`; const dirB = `${h.root}/b`;
    h.writer.ensureDirectory(dirA); h.writer.ensureDirectory(dirB);
    h.put(`${h.root}/file`, "x");
    h.link(`${h.root}/link`, dirA);
    const a = h.reader.identityOf(dirA);
    const b = h.reader.identityOf(dirB);
    expect(a.kind).toBe("directory");
    expect(b.kind).toBe("directory");
    expect(a).toEqual(h.reader.identityOf(dirA));
    expect(a).not.toEqual(b);
    expect(h.reader.identityOf(`${h.root}/nothing`)).toEqual({ kind: "absent" });
    expect(h.reader.identityOf(`${h.root}/file`)).toEqual({ kind: "not-a-directory" });
    expect(h.reader.identityOf(`${h.root}/link`)).toEqual({ kind: "not-a-directory" });
  });

  it("readFileWithoutFollowing reads a file, and refuses a link, a directory, an oversize file and a missing one", () => {
    const h = harness();
    h.put(`${h.root}/f`, "hello");
    h.writer.ensureDirectory(`${h.root}/d`);
    h.link(`${h.root}/l`, `${h.root}/f`);
    const read = h.reader.readFileWithoutFollowing(`${h.root}/f`, 100);
    expect(read.kind).toBe("read");
    if (read.kind === "read") { expect(Buffer.from(read.bytes).toString()).toBe("hello"); expect(read.size).toBe(5); }
    expect(h.reader.readFileWithoutFollowing(`${h.root}/l`, 100)).toEqual({ kind: "refused", reason: "link" });
    expect(h.reader.readFileWithoutFollowing(`${h.root}/d`, 100)).toEqual({ kind: "refused", reason: "not-a-file" });
    expect(h.reader.readFileWithoutFollowing(`${h.root}/f`, 4)).toEqual({ kind: "refused", reason: "too-large" });
    expect(h.reader.readFileWithoutFollowing(`${h.root}/missing`, 100)).toEqual({ kind: "refused", reason: "unreadable" });
  });

  it("kind answers for the path itself (a link is a link) unless followLinks is asked for", () => {
    const h = harness();
    h.put(`${h.root}/f`, "x");
    h.link(`${h.root}/l`, `${h.root}/f`);
    expect(h.reader.kind(`${h.root}/l`)).toBe("link");
    expect(h.reader.kind(`${h.root}/l`, { followLinks: true })).toBe("file");
    expect(h.reader.kind(`${h.root}/f`)).toBe("file");
    expect(h.reader.kind(h.root)).toBe("directory");
    expect(h.reader.kind(`${h.root}/nope`)).toBe("absent");
    expect(h.reader.kind(`${h.root}/f/below-a-file`)).toBe("absent");
  });

  it("copyForBackup copies a tree and never overwrites; the originals survive a refused copy", () => {
    const h = harness();
    h.put(`${h.root}/src/a/x.txt`, "x");
    h.put(`${h.root}/src/y.txt`, "y");
    h.writer.copyForBackup(`${h.root}/src`, `${h.root}/backup`);
    expect(h.reader.readText(`${h.root}/backup/a/x.txt`)).toBe("x");
    expect(h.reader.readText(`${h.root}/backup/y.txt`)).toBe("y");
    expect(() => { h.writer.copyForBackup(`${h.root}/src`, `${h.root}/backup`); }).toThrow();
    expect(h.reader.readText(`${h.root}/src/a/x.txt`)).toBe("x");
    expect(h.reader.readText(`${h.root}/backup/y.txt`)).toBe("y");
  });

  it("removeTree deletes the tree it is told; an absent path is fine unless failIfAbsent", () => {
    const h = harness();
    h.put(`${h.root}/t/a/b.txt`, "b");
    h.put(`${h.root}/keep.txt`, "k");
    h.writer.removeTree(`${h.root}/t`);
    expect(h.reader.exists(`${h.root}/t`)).toBe(false);
    expect(h.reader.exists(`${h.root}/keep.txt`)).toBe(true);
    expect(() => { h.writer.removeTree(`${h.root}/t`); }).not.toThrow();
    expect(() => { h.writer.removeTree(`${h.root}/t`, { failIfAbsent: true }); }).toThrow();
  });

  it("listFiles gives every file under the root as a '/'-separated relative path, whatever the order", () => {
    const h = harness();
    h.put(`${h.root}/s/b.txt`, "b");
    h.put(`${h.root}/s/d/c.txt`, "c");
    expect([...h.reader.listFiles(`${h.root}/s`)].sort()).toEqual(["b.txt", "d/c.txt"]);
  });

  it("the archive store: the same entries give the same bytes, listEntries never filters, extract writes only what accept returns true for", async () => {
    const h = harness();
    h.put(`${h.root}/stage/bundle.yaml`, "name: x\n");
    h.put(`${h.root}/stage/sub/a.txt`, "a");
    h.link(`${h.root}/stage/link`, "sub/a.txt");
    const entries = ["bundle.yaml", "link", "sub/a.txt"];
    const when = new Date("2026-01-01T00:00:00Z");
    await h.store.create({ stagingDir: `${h.root}/stage`, archivePath: `${h.root}/one.tgz`, entries, modifiedTime: when });
    await h.store.create({ stagingDir: `${h.root}/stage`, archivePath: `${h.root}/two.tgz`, entries, modifiedTime: when });
    expect(Buffer.from(h.reader.readBytes(`${h.root}/one.tgz`)).equals(Buffer.from(h.reader.readBytes(`${h.root}/two.tgz`)))).toBe(true);

    const listed = await h.store.listEntries(`${h.root}/one.tgz`);
    expect(listed.map((e) => e.path).sort()).toEqual(entries);
    expect(listed.find((e) => e.path === "link")?.kind).toBe("symlink");
    expect(listed.find((e) => e.path === "sub/a.txt")?.kind).toBe("file");

    h.writer.ensureDirectory(`${h.root}/out`);
    await h.store.extract({ archivePath: `${h.root}/one.tgz`, outputDir: `${h.root}/out`, accept: (e) => e.kind === "file" && e.path !== "sub/a.txt" });
    expect(h.reader.exists(`${h.root}/out/bundle.yaml`)).toBe(true);
    expect(h.reader.exists(`${h.root}/out/sub/a.txt`)).toBe(false);
    expect(h.reader.kind(`${h.root}/out/link`)).toBe("absent");

    // Defence in depth: even when the caller accepts a link, the store never writes one.
    h.writer.ensureDirectory(`${h.root}/out2`);
    await h.store.extract({ archivePath: `${h.root}/one.tgz`, outputDir: `${h.root}/out2`, accept: () => true });
    expect(h.reader.kind(`${h.root}/out2/link`)).toBe("absent");
    expect(h.reader.exists(`${h.root}/out2/sub/a.txt`)).toBe(true);
  });
});

// ---------- the domain rules, driven through the fake ----------

const MANIFEST_TIME = "2026-01-01T00:00:00Z";
function podBundle(fake: FakeBundleFs, stage: string): void {
  const rig = "name: demo\n";
  fake.seed(`${stage}/rig.yaml`, rig);
  fake.seed(`${stage}/bundle.yaml`, [
    "schema_version: 2", "name: demo", "version: '1'", `created_at: '${MANIFEST_TIME}'`, "rig_spec: rig.yaml", "agents: []",
    "integrity:", "  algorithm: sha256", "  files:", `    rig.yaml: ${createHash("sha256").update(rig).digest("hex")}`, "",
  ].join("\n"));
}

describe("R4: the domain sorts the files it hands the archive store", () => {
  it("a reader that lists backwards still gives the store an alphabetical entry list", async () => {
    const fake = new FakeBundleFs({ order: "reverse" });
    fake.seed("/s/zeta.txt", "z"); fake.seed("/s/alpha.txt", "a"); fake.seed("/s/mid/beta.txt", "b");
    expect([...fake.listFiles("/s")]).not.toEqual([...fake.listFiles("/s")].sort());
    await new BundleArchive({ archive: fake, reader: fake, writer: fake, clock: systemClock }).pack("/s", "/out/demo.rigbundle");
    expect(fake.lastCreateEntries).toEqual(["alpha.txt", "mid/beta.txt", "zeta.txt"]);
  });

  it("the domain fixes the archive time, so the caller's clock never reaches the store", async () => {
    const fake = new FakeBundleFs();
    fake.seed("/s/a.txt", "a");
    await new BundleArchive({ archive: fake, reader: fake, writer: fake, clock: systemClock }).pack("/s", "/o/demo.rigbundle");
    expect(fake.lastCreateTime?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
  });

  it("the same staging packs to the same bytes and digest twice", async () => {
    const fake = new FakeBundleFs({ order: "reverse" });
    fake.seed("/s/b.txt", "b"); fake.seed("/s/a.txt", "a");
    const archive = new BundleArchive({ archive: fake, reader: fake, writer: fake, clock: systemClock });
    expect(await archive.pack("/s", "/o/one.rigbundle")).toBe(await archive.pack("/s", "/o/two.rigbundle"));
  });
});

describe("the bundle's own rules, through the fake", () => {
  it("unpack refuses an archive carrying a link before writing anything, and the refusal label is unchanged", async () => {
    const fake = new FakeBundleFs();
    podBundle(fake, "/s");
    fake.addLink("/s/evil", "/etc/passwd");
    const archive = new BundleArchive({ archive: fake, reader: fake, writer: fake, clock: systemClock });
    await archive.pack("/s", "/o/demo.rigbundle");
    await expect(archive.unpack("/o/demo.rigbundle", "/x")).rejects.toThrow("Unsafe archive entries rejected: SymbolicLink: evil");
    expect(fake.exists("/x/rig.yaml")).toBe(false);
  });

  it("unpack verifies the digest and the content integrity", async () => {
    const fake = new FakeBundleFs();
    podBundle(fake, "/s");
    const archive = new BundleArchive({ archive: fake, reader: fake, writer: fake, clock: systemClock });
    await archive.pack("/s", "/o/ok.rigbundle");
    await expect(archive.unpack("/o/ok.rigbundle", "/x")).resolves.toBeUndefined();
    fake.seed("/o/ok.rigbundle.sha256", "0".repeat(64));
    await expect(archive.unpack("/o/ok.rigbundle", "/y")).rejects.toThrow(/Archive integrity check failed/);
    fake.seed("/s/rig.yaml", "name: tampered\n");
    await archive.pack("/s", "/o/bad.rigbundle");
    await expect(archive.unpack("/o/bad.rigbundle", "/z")).rejects.toThrow(/Content integrity verification failed: tampered: rig.yaml/);
  });
});

describe("R1: the resolver's cleanup deletes only the directory it made, by identity, through the fake", () => {
  async function resolved(): Promise<{ fake: FakeBundleFs; resolver: PodBundleSourceResolver; tempDir: string }> {
    const fake = new FakeBundleFs();
    podBundle(fake, "/s");
    const archive = new BundleArchive({ archive: fake, reader: fake, writer: fake, clock: systemClock });
    await archive.pack("/s", "/o/demo.rigbundle");
    fake.ensureDirectory("/tmp/work");
    const resolver = new PodBundleSourceResolver({ host: { tempDir: () => "/tmp/work" }, archive, reader: fake, writer: fake });
    const { tempDir } = await resolver.resolve("/o/demo.rigbundle");
    fake.removed.length = 0;
    return { fake, resolver, tempDir };
  }

  it("the directory it made, unchanged: deleted", async () => {
    const { fake, resolver, tempDir } = await resolved();
    resolver.cleanup(tempDir);
    expect(fake.removed).toEqual([tempDir]);
    expect(fake.exists(tempDir)).toBe(false);
  });

  it("absent: nothing to delete, no error, no delete call", async () => {
    const { fake, resolver, tempDir } = await resolved();
    fake.removeTree(tempDir);
    fake.removed.length = 0;
    expect(() => { resolver.cleanup(tempDir); }).not.toThrow();
    expect(fake.removed).toEqual([]);
  });

  it("not-a-directory (a file took the path): refused, nothing deleted", async () => {
    const { fake, resolver, tempDir } = await resolved();
    fake.removeTree(tempDir);
    fake.seed(tempDir, "i am a file now");
    fake.removed.length = 0;
    expect(() => { resolver.cleanup(tempDir); }).toThrow(/no longer the directory this resolver made/);
    expect(fake.removed).toEqual([]);
    expect(fake.exists(tempDir)).toBe(true);
  });

  it("a directory with another identity (moved away and replaced): refused, nothing deleted", async () => {
    const { fake, resolver, tempDir } = await resolved();
    fake.replaceDirectory(tempDir);
    fake.removed.length = 0;
    expect(() => { resolver.cleanup(tempDir); }).toThrow(/no longer the directory this resolver made/);
    expect(fake.removed).toEqual([]);
  });

  it("a path this resolver never made: refused", async () => {
    const { fake, resolver } = await resolved();
    fake.ensureDirectory("/elsewhere");
    expect(() => { resolver.cleanup("/elsewhere"); }).toThrow(/did not make it/);
    expect(fake.removed).toEqual([]);
  });
});

describe("the behaviour view's read budget is the domain's rule, through the fake", () => {
  it("a file that fits the per-file cap but not what is left of the 8 MiB budget is omitted, not read", () => {
    const fake = new FakeBundleFs({ order: "reverse" });
    const mib = "a".repeat(1024 * 1024);
    for (let i = 1; i <= 7; i++) fake.seed(`/arch/f${String(i)}.txt`, mib);
    fake.seed("/arch/rig.yaml", "name: demo\nversion: '1'\npods:\n- id: team\n  members:\n  - {id: shell, agent_ref: 'builtin:terminal', profile: none, runtime: terminal, cwd: .}\n");
    fake.seed("/arch/z8.txt", mib);
    const view = inspectBundleBehaviour(fake, "/arch", { manifest: { schema_version: 2, rig_spec: "rig.yaml" }, generator: { openrigVersion: "0.6.6" }, digestValid: true, filesVerified: true });
    if (view.state !== "generated") throw new Error(view.reason);
    expect(view.unknownBeforeLaunch.find((item) => item.subject === "unread text")?.sourceRefs).toEqual([{ path: "z8.txt" }]);
  });
});

describe("materialize: a root that vanishes between the backup and the removal is a refusal, not a silent pass (through the fake)", () => {
  it("removeTree is asked to fail on an absent root, so the install reports files may have been written", () => {
    class VanishingAfterBackup extends FakeBundleFs {
      override copyForBackup(from: string, to: string): void { super.copyForBackup(from, to); this.removeTree(from); }
    }
    const fake = new VanishingAfterBackup();
    fake.seed("/ex/a.txt", "new");
    fake.seed("/t/a.txt", "old");
    expect(() => new PodBundleInstaller({ host: { openrigHome: () => "/oh" }, reader: fake, writer: fake }).materialize("/ex", "/t", true)).toThrow(/Bundle files may have been written to \/t/);
  });
});

describe("a carried project's files stay owner-writable in staging, whatever the source mode (real adapters)", () => {
  let tmp: string | undefined;
  afterEach(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); tmp = undefined; });
  it("a read-only source file is staged with the owner-write bit", () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "r-mode-")));
    const proj = path.join(tmp, "proj"); const staging = path.join(tmp, "staging");
    fs.mkdirSync(proj); fs.mkdirSync(staging);
    fs.writeFileSync(path.join(proj, "project.yaml"), "id: demo\n");
    fs.writeFileSync(path.join(proj, "SPEC.md"), "spec\n", { mode: 0o400 });
    vendorProjectDir(proj, staging, productionVendoredReadDeps, bundleIo);
    expect(fs.statSync(path.join(staging, "project", "SPEC.md")).mode & 0o200).toBe(0o200);
  });
});

// ---------- R3: archive entry types in the bundle's words, through the real tar adapter ----------

describe("R3: every tar entry type reaches the domain as an ArchiveEntryKind, with the refusal contract unchanged", () => {
  // tar's own type name -> the kind the bundle sees -> the refusal for an entry at "agents/x/e" (null: accepted)
  const TABLE: readonly [string | undefined, string, string | null][] = [
    ["File", "file", null], ["OldFile", "file", null], ["ContiguousFile", "file", null], ["Directory", "directory", null],
    ["SymbolicLink", "symlink", "SymbolicLink: agents/x/e"], ["Link", "hardlink", "Link: agents/x/e"],
    ["FIFO", "fifo", "FIFO: agents/x/e"], ["CharacterDevice", "character-device", "CharacterDevice: agents/x/e"],
    ["BlockDevice", "block-device", "BlockDevice: agents/x/e"],
    ["GNUDumpDir", "other", null], ["NextFileHasLongPath", "other", null], ["Unsupported", "other", null], [undefined, "other", null],
  ];
  it.each(TABLE)("%s is kind %s and is refused as %s", (tarType, kind, refusal) => {
    expect(archiveEntryKind(tarType)).toBe(kind);
    expect(unsafeArchiveEntryReason("agents/x/e", archiveEntryKind(tarType))).toBe(refusal);
  });

  let tmp: string | undefined;
  afterEach(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); tmp = undefined; });

  it("a real archive carrying a file, a symlink, a hard link and a FIFO is listed by the real adapter with those kinds", async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "r3-"));
    const src = path.join(tmp, "src");
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, "f.txt"), "f");
    fs.symlinkSync("f.txt", path.join(src, "sym"));
    fs.linkSync(path.join(src, "f.txt"), path.join(src, "hard"));
    execFileSync("mkfifo", [path.join(src, "pipe")]);
    const archive = path.join(tmp, "a.tgz");
    // System tar: node-tar blocks opening a writer-less FIFO when packing it.
    execFileSync("tar", ["-czf", archive, "-C", src, "f.txt", "sym", "hard", "pipe"], { timeout: 10000 });
    const listed = await new NodeBundleArchiveStore().listEntries(archive);
    expect(Object.fromEntries(listed.map((e) => [e.path, e.kind]))).toEqual({ "f.txt": "file", sym: "symlink", hard: "hardlink", pipe: "fifo" });
    const reader = new NodeBundleFileReader(); const writer = new NodeBundleFileWriter();
    const collected = await new BundleArchive({ archive: new NodeBundleArchiveStore(), reader, writer, clock: systemClock }).collectUnsafeEntries(archive);
    expect(collected.sort()).toEqual(["FIFO: pipe", "Link: hard", "SymbolicLink: sym"]);
  });
});
