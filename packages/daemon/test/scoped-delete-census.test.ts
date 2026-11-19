// workspaces-42t: a recursive delete of a computed path deletes only what its caller made. On 2026-11-19 a test mutant turned a
// teardown into a recursive delete of /tmp. This census reads every product source (packages/*/src) with the TypeScript parser
// (helpers/scoped-delete-census.ts): each recursive delete (an fs rm/rmdir whose options set `recursive`, rimraf, trash, a spawn of
// `rm -r`/`rm -f` or `gio trash`) is either PROVABLE, its target only ever a directory the same code made with mkdtemp (or a literal
// path inside one), or listed below by its file, its enclosing function and its target text, with the reason it deletes only what
// its caller made. The list must match the tree exactly, by count, so an entry cannot go stale and a new unprovable delete is a
// decision, not a silent pass. A temporary directory that crosses a function boundary goes through adapters/owned-temp.ts
// (makeOwnedTemp, removeOwnedTemp), which refuses at run time any path this process did not make.
//
// Non-recursive forced deletes (`rmSync(p, { force: true })`, a literal `rm -f file`) cannot take a tree: without `recursive` they
// remove one file or an empty directory and fail on anything else. They are pinned by file below, so a new one is a decision too.
// The classifier fails closed (verify-sec F1, F2): a target written any way it does not fully read, options with a spread or a
// computed key, and an rm or delete command it cannot read all count as unprovable recursive deletes.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { scanDeletes } from "./helpers/scoped-delete-census.js";

const PACKAGES = fileURLToPath(new URL("../../", import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return ["node_modules", "dist"].includes(e.name) ? [] : sources(full);
    return /\.(ts|tsx|mts|cts)$/.test(e.name) && !e.name.endsWith(".d.ts") ? [full] : [];
  });
}

const JIM_WORKSPACE = "Jim, 2026-11-19: workspace items are deletable by rm/delete/prune; targets are always <root>/<name> from a symlink-skipping scan";

/** Recursive deletes the parser cannot prove, by `<file>|<enclosing function>|<target>`: how many, and why each deletes only its own. */
const LISTED: Record<string, { count: number; why: string }> = {
  "cli/src/commands/destroy.ts|removePath|targetPath": { count: 1, why: "rig destroy's targets (state root, transcripts) come from configuration; executeDestroy refuses, before anything else, a target that is the filesystem root, the home directory or an ancestor of it (unsafeDestroyTarget)" },
  "cli/src/commands/scope.ts|action(callback)|sliceAbs": { count: 1, why: "the slice folder is claimed by an exclusive mkdirSync (EEXIST if another creator made it) and rolled back only when createdSlice" },
  "daemon/src/adapters/hook-seen-store.ts|HookSeenStore.discardSpool|this.spoolDir(seat)": { count: 1, why: "the store's own spool: <root>/<seatGateFolder(seat)>/spool, where seatGateFolder percent-encodes every '/' and '.'" },
  "daemon/src/adapters/hook-seen-store.ts|HookSeenStore.discardSpool|this.resentDir(seat)": { count: 1, why: "the store's own resend counts: <root>/<seatGateFolder(seat)>/resent" },
  "daemon/src/adapters/owned-temp.ts|remove|p": { count: 1, why: "removeOwnedTemp's remover: called only after the path is checked to be a directory makeOwnedTemp made, or inside one" },
  "daemon/src/adapters/plugin-vendor-fs.ts|removeTree|p": { count: 1, why: "the vendor swap's remover (plugin-vendor-service.ts): its staged tree (an exclusive makeDir), the old copy it renamed aside, and leftovers named .<plugin>.openrig-(staging|old)-* that only the swap creates" },
  "daemon/src/domain/agent-images/agent-image-library-service.ts|AgentImageLibraryService.install|targetDir": { count: 1, why: "the image directory is created by an exclusive mkdirSync in this call and removed only when that install did not finish" },
  "daemon/src/domain/bundle-source-resolver.ts|removeTree|p": { count: 1, why: "the resolvers' remover: cleanup calls it only after refuseUnlessMade proves the path is an extraction directory that resolver made with mkdtemp, still the same directory (device and inode)" },
  "daemon/src/domain/bundle-source-resolver.ts|materializePodBundle|nodePath.join(targetRoot, rel)": { count: 1, why: "an explicitly requested stopped-team replacement: each rel comes from walking the extracted bundle (directory entries, no '..'), and every original is copied to a fresh mkdtemp backup before any is removed" },
  "daemon/src/domain/context-packs/context-pack-library-service.ts|ContextPackLibraryService.composeFromFiles|targetDir": { count: 2, why: "the pack directory is created by an exclusive mkdirSync in this call (createdTarget) and removed only when that compose failed or did not index as itself" },
  "daemon/src/domain/context-packs/context-pack-library-service.ts|ContextPackLibraryService.removeByRef|removedPath": { count: 1, why: JIM_WORKSPACE },
  "daemon/src/domain/skill-catalog.ts|reconcileSkillLoadout|action.target": { count: 1, why: "rollback of this apply: each action.target was written by this call (its original moved to the mkdtemp staging root first) and is restored from that backup" },
  "daemon/src/routes/agent-images.ts|delete(callback)|entry.sourcePath": { count: 1, why: JIM_WORKSPACE },
  "daemon/src/routes/agent-images.ts|post(callback)|entry.sourcePath": { count: 1, why: `${JIM_WORKSPACE} (prune)` },
};

/** Non-recursive forced deletes in product sources, by file. */
const SINGLE_SRC: Record<string, number> = {
  "cli/src/commands/host.ts": 1, "cli/src/commands/proof.ts": 1, "cli/src/lib/bundle-configuration.ts": 1, "cli/src/lib/codex-auth.ts": 2,
  "cli/src/lib/scope/mission-composition.ts": 1, "cli/src/lib/scope/slice-claims.ts": 1, "cli/src/node-runtime-gate.ts": 1,
  "daemon/src/adapters/activity-endpoint-file.ts": 1, "daemon/src/adapters/boot-instant-file-store.ts": 1, "daemon/src/adapters/hook-seen-store.ts": 3,
  "daemon/src/adapters/node-shim-files.ts": 1, "daemon/src/adapters/seat-lease-store.ts": 1, "daemon/src/adapters/stub-runner.ts": 1,
  "daemon/src/domain/builtin-policy-reference.ts": 1, "daemon/src/domain/credential-file.ts": 1, "daemon/src/domain/skill-catalog.ts": 2, // was 3 until workspaces-727 (a9498e7cd) removed one
  "daemon/src/domain/workspace/project-registration.ts": 1, "daemon/src/routes/hosts.ts": 1,
};

describe("a recursive delete of a computed path deletes only what its caller made (workspaces-42t)", () => {
  it("product sources: every recursive delete is provable or listed with its reason, and the list is exact", () => {
    // Fail closed (verify-sec F5): every package (a folder of packages/ with a package.json) has a src that is read without error and
    // yields files; a root that cannot be read throws here instead of dropping out.
    const packages = readdirSync(PACKAGES, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(PACKAGES, e.name, "package.json"))).map((e) => e.name);
    expect(packages.sort()).toEqual(expect.arrayContaining(["cli", "daemon", "tui", "ui"]));
    const perRoot = packages.map((p) => ({ p, files: sources(join(PACKAGES, p, "src")) }));
    for (const { p, files } of perRoot) expect(files.length, `packages/${p}/src yields no source file`).toBeGreaterThan(0);
    const files = perRoot.flatMap((r) => r.files);
    const scans = files.map((f) => ({ file: relative(PACKAGES, f).replace(/\\/g, "/"), scan: scanDeletes(relative(PACKAGES, f).replace(/\\/g, "/"), readFileSync(f, "utf8")) }));
    const found = scans.flatMap((x) => x.scan.recursive);
    const single = Object.fromEntries(scans.filter((x) => x.scan.forcedSingle > 0).map((x) => [x.file, x.scan.forcedSingle]));
    expect(single, "non-recursive forced deletes, by file (verify-sec F2: kept in the global census)").toEqual(SINGLE_SRC);
    const unprovable: Record<string, number> = {};
    for (const d of found.filter((x) => !x.provable)) unprovable[d.key] = (unprovable[d.key] ?? 0) + 1;
    expect(unprovable).toEqual(Object.fromEntries(Object.entries(LISTED).map(([k, { count }]) => [k, count])));
    // Positive controls: the census reads the product tree (well over a thousand files) and finds provable deletes in it, so an
    // exact list cannot come from a census that read nothing.
    expect(files.length).toBeGreaterThan(1000);
    expect(found.filter((x) => x.provable).length, JSON.stringify(found.filter((x) => x.provable).map((x) => x.key))).toBeGreaterThanOrEqual(10);
  });

  const keyOf = (body: string): Array<[string, boolean]> => scanDeletes("row.ts", body).recursive.map((d) => [d.target, d.provable]);
  it.each([
    ["a mkdtemp directory itself", `function f() { const dir = mkdtempSync(join(tmpdir(), "x-")); rmSync(dir, { recursive: true, force: true }); }`, [["dir", true]]],
    ["a literal path inside one", `function f() { const dir = fs.mkdtempSync(p); fs.rmSync(join(dir, "sub", "x"), { recursive: true }); }`, [[`join(dir, "sub", "x")`, true]]],
    ["the temp root itself is not made here", `function f() { rmSync(tmpdir(), { recursive: true, force: true }); }`, [["tmpdir()", false]]],
    ["the parent of a mkdtemp directory", `function f() { const dir = mkdtempSync(p); rmSync(dirname(dir), { recursive: true }); }`, [["dirname(dir)", false]]],
    ["a part that climbs out", `function f() { const dir = mkdtempSync(p); rmSync(join(dir, ".."), { recursive: true }); }`, [[`join(dir, "..")`, false]]],
    ["a computed part", `function f(name: string) { const dir = mkdtempSync(p); rmSync(join(dir, name), { recursive: true }); }`, [["join(dir, name)", false]]],
    ["a parameter", `function f(dir: string) { rmSync(dir, { recursive: true, force: true }); }`, [["dir", false]]],
    ["a later assignment of something else", `function f() { let dir = mkdtempSync(p); dir = tmpdir(); rmSync(dir, { recursive: true }); }`, [["dir", false]]],
    ["an assignment in a closure", `function f() { let dir = mkdtempSync(p); const g = () => { dir = "/"; }; g(); rmSync(dir, { recursive: true }); }`, [["dir", false]]],
    ["null first, then mkdtemp, through an alias", `function f() { let tmp: string | null = null; const root = mkdtempSync(p); tmp = root; if (tmp) rmSync(tmp, { recursive: true }); }`, [["tmp", true]]],
    ["an awaited promise mkdtemp", `async function f() { const dir = await mkdtemp(p); await rm(dir, { recursive: true, force: true }); }`, [["dir", true]]],
    ["a field", `class C { d = ""; f() { rmSync(this.d, { recursive: true }); } }`, [["this.d", false]]],
    ["recursive: false is not a tree delete", `function f(p: string) { rmSync(p, { recursive: false, force: true }); }`, []],
    ["force alone is not a tree delete", `function f(p: string) { rmSync(p, { force: true }); }`, []],
    ["computed options are counted", `function f(p: string, o: object) { rmSync(p, o); }`, [["p", false]]],
    ["rimraf", `function f(p: string) { rimrafSync(p); }`, [["p", false]]],
    ["a shell rm -rf", `function f(p: string) { execFileSync("rm", ["-rf", p]); }`, [[`["-rf", p]`, false]]],
    // verify-sec F1: any write the parser does not fully read makes the target unprovable.
    ["a destructuring assignment in a closure", `function f() { let t = mkdtempSync(p); const g = () => { [t] = ["/"]; }; g(); rmSync(t, { recursive: true }); }`, [["t", false]]],
    ["an object destructuring assignment", `function f() { let t = mkdtempSync(p); ({ t } = { t: "/" }); rmSync(t, { recursive: true }); }`, [["t", false]]],
    ["a for..of reassignment", `function f() { let t = mkdtempSync(p); for (t of ["/"]) {} rmSync(t, { recursive: true }); }`, [["t", false]]],
    ["a for..in reassignment", `function f() { let t = mkdtempSync(p); for (t in { "/": 1 }) {} rmSync(t, { recursive: true }); }`, [["t", false]]],
    ["a compound assignment", `function f() { let t = mkdtempSync(p); t += "/.."; rmSync(t, { recursive: true }); }`, [["t", false]]],
    ["a for..of declaration of the same name", `function f() { const t = mkdtempSync(p); rmSync(t, { recursive: true }); for (const t of ["/"]) rmSync(t, { recursive: true }); }`, [["t", false], ["t", false]]],
    ["a read in a pattern is not a write", `function f() { const t = mkdtempSync(p); g([t], { t }); rmSync(t, { recursive: true }); }`, [["t", true]]],
    // verify-sec F2: options and commands it cannot fully read count as recursive.
    ["recursive: false then a spread", `function f(p: string, o: object) { rmSync(p, { recursive: false, ...o }); }`, [["p", false]]],
    ["a computed recursive key", `function f(p: string) { rmSync(p, { ["recursive"]: true }); }`, [["p", false]]],
    ["a quoted recursive key", `function f(p: string) { rmSync(p, { "recursive": true }); }`, [["p", false]]],
    ["rm --recursive", `function f(p: string) { execFileSync("rm", ["--recursive", p]); }`, [[`["--recursive", p]`, false]]],
    ["/bin/rm -rf", `function f(p: string) { execFileSync("/bin/rm", ["-rf", p]); }`, [[`["-rf", p]`, false]]],
    ["rm in a shell string", `function f(p: string) { execSync("rm -rf " + p); }`, [[`"rm -rf " + p`, false]]],
    ["rm with a computed operand", `function f(p: string) { execFileSync("rm", ["-f", p]); }`, [[`["-f", p]`, false]]],
  ] as const)("%s", (_name, body, want) => {
    expect(keyOf(body)).toEqual(want);
  });

  it("names a delete by its file, enclosing function and target (no line), so a move does not stale the list", () => {
    const body = `class Store { wipe(seat: string) { fs.rmSync(this.dir(seat), { recursive: true, force: true }); } }\nconst x = { removeDir: (p: string) => fs.rmSync(p, { recursive: true }) };`;
    expect(scanDeletes("a.ts", body).recursive.map((d) => d.key)).toEqual(["a.ts|Store.wipe|this.dir(seat)", "a.ts|removeDir|p"]);
    expect(scanDeletes("a.ts", body).forcedSingle).toBe(0);
    expect(scanDeletes("a.ts", `rmSync(f, { force: true }); rmSync(g, { force: true });`).forcedSingle).toBe(2);
    // a literal rm -f of one file is a single forced delete, not a tree one (verify-sec F2)
    expect(scanDeletes("a.ts", `execFileSync("rm", ["-f", "/tmp/x.sock"]);`)).toEqual({ recursive: [], forcedSingle: 1 });
    expect(scanDeletes("a.ts", `execFileSync("/bin/rm", ["-f", "/tmp/x.sock"]);`)).toEqual({ recursive: [], forcedSingle: 1 }); // a path to rm is rm
    // every word literal: --recursive alone decides it
    expect(scanDeletes("a.ts", `execFileSync("rm", ["--recursive", "/tmp/x"]);`).recursive.map((d) => d.provable)).toEqual([false]);
  });
});
