// workspaces-ca02.5: bundle create's vendored reads decide on answers in the bundle's own words (missing / inaccessible /
// unresolvable), never on an errno. Domain rows drive the public entries (readContainedVendoredFile, PodBundleAssembler.assemble)
// with ports that answer; adapter rows pin the node mapping, an unknown errno, an Error with no code and a non-Error.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isRecoverableVendoredFailure, readContainedVendoredFile, VendoredFileRefused, VendoredFileUnavailable, type VendoredReadDeps,
} from "../src/domain/vendored-file-guard.js";
import { PodBundleAssembler, type PodAssemblerFsOps } from "../src/domain/pod-bundle-assembler.js";
import { createNodePodAssemblerFsOps } from "../src/adapters/node-bundle-fs-ops.js";
import { productionVendoredReadDeps } from "../src/adapters/node-guarded-file-reader.js";
import { must } from "./helpers/must.js";
import { systemClock } from "../src/adapters/system-clock.js";
/** The node mapping, loaded per row: the module is new in ca02.5, so at the base each adapter row fails on its own, not the file. */
const answers = () => import("../src/adapters/node-vendored-read-answers.js");

const errno = (code: string) => Object.assign(new Error(`${code}: failed`), { code });
/** A read that fails with exactly what it is given: node:fs never throws a non-Error, so these rows hand one in on purpose. */
const failingWith = (err: unknown) => (): number => { throw err; };
const guardOk = (realPath: string) => ({ ok: true as const, realPath, bytes: 1, content: "x", raw: Buffer.from("x"), mode: 0o644 });
const deps = (over: Partial<VendoredReadDeps>): VendoredReadDeps => ({
  realpath: (p) => p, resolve: (p) => ({ kind: "real", path: p }), check: (_r, p) => guardOk(p), ...over,
});

describe("the contained read decides on the resolve answer, never an errno", () => {
  it("an inaccessible path is unavailable, inaccessible, with the platform's name in the message", () => {
    const d = deps({ resolve: () => ({ kind: "unavailable", reason: "inaccessible", detail: "EACCES" }) });
    const thrown = (() => { try { readContainedVendoredFile(d, "/root", "a", "/root/a"); return null; } catch (e) { return e; } })();
    expect(thrown).toBeInstanceOf(VendoredFileUnavailable);
    expect(thrown).toMatchObject({ reason: "inaccessible", message: 'bundled file "a" could not be resolved (EACCES); a broken symlink or a removed file' });
  });
  it("an unresolvable path is unavailable, unresolvable", () => {
    const d = deps({ resolve: () => ({ kind: "unavailable", reason: "unresolvable", detail: "unreadable" }) });
    expect(() => readContainedVendoredFile(d, "/root", "a", "/root/a")).toThrow(expect.objectContaining({ reason: "unresolvable" }));
  });
  it("the path the resolve answer gives is the one held to the root", () => {
    const d = deps({ resolve: () => ({ kind: "real", path: "/outside/a" }) });
    expect(() => readContainedVendoredFile(d, "/root", "a", "/root/a")).toThrow(VendoredFileRefused);
  });
  it("only missing and inaccessible are recoverable", () => {
    expect([isRecoverableVendoredFailure("missing"), isRecoverableVendoredFailure("inaccessible"), isRecoverableVendoredFailure("unresolvable")])
      .toEqual([true, true, false]);
  });
});

describe("bundle create's declared-skill recovery reads the answers, never an errno", () => {
  let tmp: string;
  let persona: string;
  const warning = 'Agent "impl-agent" has unresolved declared skill "greet" at "skills/greet" (missing or inaccessible)';
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ca02-5-vendored-")));
    persona = path.join(tmp, "agents", "impl");
    fs.mkdirSync(path.join(persona, "skills", "greet"), { recursive: true });
    fs.writeFileSync(path.join(persona, "skills", "greet", "SKILL.md"), "# greet\n");
    fs.writeFileSync(path.join(persona, "notes.md"), "notes\n");
    fs.writeFileSync(path.join(persona, "agent.yaml"), [
      "name: impl-agent", 'version: "1.0.0"', "resources:", "  skills:", "    - id: greet", "      path: skills/greet",
      "profiles:", "  default:", "    uses:", "      skills: [greet]",
    ].join("\n"));
    fs.writeFileSync(path.join(tmp, "rig.yaml"), ['version: "0.2"', "name: r", "pods:", "  - id: dev", "    label: dev", "    members:", "      - id: impl",
      '        agent_ref: "local:agents/impl"', "        profile: default", "        runtime: claude-code", "        cwd: .", "    edges: []", "edges: []"].join("\n"));
  });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const skillFile = () => path.join(persona, "skills", "greet", "SKILL.md");
  const assemble = (over: Partial<PodAssemblerFsOps>) => new PodBundleAssembler({ fsOps: { ...createNodePodAssemblerFsOps(undefined), ...over }, clock: systemClock })
    .assemble({ rigRoot: tmp, rigSpecPath: path.join(tmp, "rig.yaml"), outputDir: path.join(tmp, "staged"), bundleName: "b", bundleVersion: "1.0.0" });
  const listedWith = (answer: "missing" | "inaccessible" | "unresolvable"): PodAssemblerFsOps["listFiles"] => (dir, onUnreadable) => {
    const listed = createNodePodAssemblerFsOps(undefined).listFiles(dir);
    if (onUnreadable?.(path.join(persona, "skills", "greet"), answer)) return listed.filter((f) => !f.startsWith("skills/"));
    throw new Error(`listing refused: ${answer}`);
  };

  it("a declared skill folder answered missing is a warning, and the bundle is made", () => {
    expect(assemble({ listFiles: listedWith("missing") }).warnings).toEqual([warning]);
  });
  it("a declared skill folder answered inaccessible is a warning, and the bundle is made", () => {
    expect(assemble({ listFiles: listedWith("inaccessible") }).warnings).toEqual([warning]);
  });
  it("a folder answered unresolvable is not recovered: the listing failure is thrown", () => {
    expect(() => assemble({ listFiles: listedWith("unresolvable") })).toThrow("listing refused: unresolvable");
  });
  it("a declared skill file whose path resolves to missing is a warning", () => {
    const real = createNodePodAssemblerFsOps(undefined);
    const result = assemble({ resolveVendoredPath: (p) => p === skillFile() ? { kind: "unavailable", reason: "missing", detail: "ENOENT" } : real.resolveVendoredPath(p) });
    expect(result.warnings).toEqual([warning]);
  });
  it("a declared skill file whose path is unresolvable is not recovered: bundle create is refused with the platform's name", () => {
    const real = createNodePodAssemblerFsOps(undefined);
    const run = () => assemble({ resolveVendoredPath: (p) => p === skillFile() ? { kind: "unavailable", reason: "unresolvable", detail: "ELOOP" } : real.resolveVendoredPath(p) });
    expect(run).toThrow(expect.objectContaining({ reason: "unresolvable" }));
    expect(run).toThrow("(ELOOP)");
  });
  it("a declared skill file whose mode is inaccessible is a warning", () => {
    const real = createNodePodAssemblerFsOps(undefined);
    const result = assemble({ fileMode: (p) => p === skillFile() ? { kind: "unavailable", reason: "inaccessible", message: "EACCES: stat" } : must(real.fileMode?.(p)) });
    expect(result.warnings).toEqual([warning]);
  });
  it("a file outside any declared skill whose mode is missing refuses bundle create with the platform's message", () => {
    const real = createNodePodAssemblerFsOps(undefined);
    const notes = path.join(persona, "notes.md");
    expect(() => assemble({ fileMode: (p) => p === notes ? { kind: "unavailable", reason: "missing", message: "ENOENT: stat notes" } : must(real.fileMode?.(p)) }))
      .toThrow(expect.objectContaining({ reason: "missing", message: "ENOENT: stat notes" }));
  });
  it("a raw platform error the port did not answer in the bundle's words is never recovered, even one carrying ENOENT", () => {
    const real = createNodePodAssemblerFsOps(undefined);
    const raw = errno("ENOENT");
    expect(() => assemble({ readVendoredFile: (r, p) => { if (p === skillFile()) throw raw; return real.readVendoredFile(r, p); } })).toThrow(raw);
  });
  it("a policy refusal under a declared skill is still a refusal, never a warning", () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "ca02-5-out-"));
    try {
      fs.writeFileSync(path.join(out, "s.txt"), "outside");
      fs.symlinkSync(path.join(out, "s.txt"), path.join(persona, "skills", "greet", "leak.txt"));
      expect(() => assemble({})).toThrow(VendoredFileRefused);
    } finally { fs.rmSync(out, { recursive: true, force: true }); }
  });
});

describe("node adapter: each errno mapped once, at the edge", () => {
  it.each([["ENOENT", "missing"], ["EACCES", "inaccessible"], ["EPERM", "inaccessible"], ["ELOOP", "unresolvable"], ["ENOTDIR", "unresolvable"]] as const)(
    "%s is %s", async (code, reason) => { expect((await answers()).vendoredUnavailableReasonOf(errno(code))).toBe(reason); });
  it.each([
    ["an Error with no code", new Error("no code")],
    ["a non-Error carrying ENOENT", { code: "ENOENT" }],
    ["a non-Error carrying EACCES", { code: "EACCES" }],
  ] as const)("%s is unresolvable", async (_label, err) => { expect((await answers()).vendoredUnavailableReasonOf(err)).toBe("unresolvable"); });

  it("a path that resolves is real; one that fails carries its reason and the errno name for the message", async () => {
    const { vendoredRealPathOf } = await answers();
    expect(vendoredRealPathOf(() => "/r/a")).toEqual({ kind: "real", path: "/r/a" });
    expect(vendoredRealPathOf(() => { throw errno("ENOENT"); })).toEqual({ kind: "unavailable", reason: "missing", detail: "ENOENT" });
    expect(vendoredRealPathOf(() => { throw errno("ELOOP"); })).toEqual({ kind: "unavailable", reason: "unresolvable", detail: "ELOOP" });
    expect(vendoredRealPathOf(() => { throw new Error("no code"); })).toEqual({ kind: "unavailable", reason: "unresolvable", detail: "unreadable" });
  });

  it("a mode that reads is a mode; missing and inaccessible carry the platform's message", async () => {
    const { vendoredFileModeOf } = await answers();
    expect(vendoredFileModeOf(() => 0o640)).toEqual({ kind: "mode", mode: 0o640 });
    expect(vendoredFileModeOf(() => { throw errno("ENOENT"); })).toEqual({ kind: "unavailable", reason: "missing", message: "ENOENT: failed" });
    expect(vendoredFileModeOf(() => { throw errno("EPERM"); })).toEqual({ kind: "unavailable", reason: "inaccessible", message: "EPERM: failed" });
  });
  it.each([
    ["an unknown errno", errno("ELOOP")],
    ["an Error with no code", new Error("no code")],
    ["a non-Error carrying ENOENT", { code: "ENOENT" }],
  ] as const)("%s from the mode read is thrown as it came", async (_label, err) => {
    const { vendoredFileModeOf } = await answers();
    expect(() => vendoredFileModeOf(failingWith(err))).toThrow(expect.anything());
    try { vendoredFileModeOf(failingWith(err)); } catch (e) { expect(e).toBe(err); }
  });

  describe("on the real filesystem", () => {
    let dir: string;
    beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ca02-5-real-"))); });
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    it("resolve: a file is real, a dangling link is missing, a path under a file is unresolvable (ENOTDIR)", () => {
      fs.writeFileSync(path.join(dir, "f"), "x");
      fs.symlinkSync(path.join(dir, "absent"), path.join(dir, "dangling"));
      const ops = createNodePodAssemblerFsOps(undefined);
      expect(ops.resolveVendoredPath(path.join(dir, "f"))).toEqual({ kind: "real", path: path.join(dir, "f") });
      expect(productionVendoredReadDeps.resolve(path.join(dir, "dangling"))).toEqual({ kind: "unavailable", reason: "missing", detail: "ENOENT" });
      expect(ops.resolveVendoredPath(path.join(dir, "f", "x"))).toEqual({ kind: "unavailable", reason: "unresolvable", detail: "ENOTDIR" });
    });
    it("fileMode: a file's bits, an absent file is missing", () => {
      fs.writeFileSync(path.join(dir, "f"), "x", { mode: 0o640 });
      const ops = createNodePodAssemblerFsOps(undefined);
      expect(must(ops.fileMode?.(path.join(dir, "f")))).toEqual({ kind: "mode", mode: 0o640 });
      expect(must(ops.fileMode?.(path.join(dir, "absent")))).toMatchObject({ kind: "unavailable", reason: "missing" });
    });
    it("listFiles: an absent folder is answered missing; a false answer throws the platform's error", () => {
      const ops = createNodePodAssemblerFsOps(undefined);
      const answers: string[] = [];
      expect(ops.listFiles(path.join(dir, "absent"), (_p, reason) => { answers.push(reason); return true; })).toEqual([]);
      expect(answers).toEqual(["missing"]);
      expect(() => ops.listFiles(path.join(dir, "absent"), () => false)).toThrow(expect.objectContaining({ code: "ENOENT" }));
    });
    it("listFiles: a folder under a file is answered unresolvable, and the platform's error is thrown", () => {
      fs.writeFileSync(path.join(dir, "f"), "x");
      const answers: string[] = [];
      expect(() => createNodePodAssemblerFsOps(undefined).listFiles(path.join(dir, "f", "x"), (_p, reason) => { answers.push(reason); return false; }))
        .toThrow(expect.objectContaining({ code: "ENOTDIR" }));
      expect(answers).toEqual(["unresolvable"]);
    });
  });
});
