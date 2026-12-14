// workspaces-7c2 (CoS ruling A-scoped): production reaches git and the tree for the catalog git judgement only through the
// CatalogRepositoryReads port, wired with the adapter at startup.ts and in the CLI. Since workspaces-jda9 the port is required by every
// guarded function and context (the type checker enforces it) and the domain has no fallback, so this census keeps what the types
// cannot: that the composition roots name the adapter, and that no guarded function is aliased away from its direct call. It reads the syntax
// tree (helpers/catalog-git-port-census.ts): the threat line is ordinary code that forgets or loses the port (a missing property,
// a comment in its place, an alias, a spread that does not carry it); deliberate evasion of the census is out of scope.
// verify-sec's FAIL at 529d143fe: the first census matched raw text, so a comment passed and an alias went unseen. Its FAIL at
// b742cf150: a renamed import passed, and an object variable was resolved to the wrong declaration; so renamed imports are aliases and
// the port must be written in the call (CoS ruling). The fixtures below are one negative per form, beside the positive it must not be
// confused with.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { funnelCarries, portCensus, portDeclarations } from "./helpers/catalog-git-port-census.js";

const PACKAGES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ROOTS = [path.join(PACKAGES, "daemon", "src"), path.join(PACKAGES, "cli", "src")];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (/\.(ts|tsx|mts|cts)$/.test(name) && !/\.d\.[mc]?ts$/.test(name)) out.push(p);
  }
  return out;
}

const files = ROOTS.flatMap(sourceFiles);
const production = portCensus(files.map((f) => ({ name: path.relative(PACKAGES, f), text: readFileSync(f, "utf8") })));
const one = (text: string) => portCensus([{ name: "fixture.ts", text }]);
const whys = (text: string) => one(text).violations.map((v) => `${v.name}: ${v.why}`);

describe("the catalog git judgement's port reaches every production call (workspaces-7c2)", () => {
  it("population: the census reads both packages and finds every known caller", () => {
    expect(files.length).toBeGreaterThan(500);
    const where = new Set(production.sites.map((s) => `${s.file} ${s.name}`));
    for (const known of [
      "cli/src/commands/skill.ts resolveSkillLoadout", "cli/src/commands/context.ts resolveSkillLoadout",
      "daemon/src/domain/profile-resolver.ts catalogGitProblem", "daemon/src/domain/profile-resolver.ts resolveSkillLoadout",
      "daemon/src/domain/host-readiness.ts judgeCatalogGit", "daemon/src/domain/host-readiness.ts catalogGitDirs",
      "daemon/src/domain/rigspec-instantiator.ts resolveNodeConfig", "daemon/src/domain/rigspec-preflight.ts resolveNodeConfig",
      "daemon/src/routes/rigspec.ts rigPreflight", "daemon/src/domain/bootstrap-orchestrator.ts rigPreflight",
      "daemon/src/startup.ts composePodRigInstantiator", "daemon/src/adapters/sqlite-running-name-composition.ts PodRigInstantiator", "daemon/src/startup.ts HostReadinessService",
      "cli/src/commands/skill.ts reconcileSkillLoadout", "cli/src/commands/context.ts reconcileSkillLoadout",
    ]) expect(where, known).toContain(known);
  });

  it("every production call carries the port, and no guarded function is reached other than by a direct call", () => {
    expect(production.violations.map((v) => `${v.file}:${String(v.line)} ${v.name}: ${v.why}`)).toEqual([]);
  });

  // workspaces-vo33: the reader's and the planner's git questions go to the port; the domain file runs no git, and imports no way to.
  it("the catalog reader runs no git of its own", () => {
    const text = readFileSync(path.join(PACKAGES, "daemon/src/domain/skill/skill-catalog.ts"), "utf8");
    expect(text).not.toMatch(/from "(node:)?child_process"/);
    expect(text.match(/(?<![.\w])(execFileSync|execSync|spawnSync|execFile|exec|spawn)\(/g) ?? []).toEqual([]);
  });

  // workspaces-je62: the tree reads and the writes go through ports too; the domain file holds no file-system import of its own.
  it("the catalog reader reads and writes no file of its own", () => {
    const text = readFileSync(path.join(PACKAGES, "daemon/src/domain/skill/skill-catalog.ts"), "utf8");
    expect(text).not.toMatch(/from "(node:)?fs(\/promises)?"/);
    expect(text.match(/(?<![.\w])(existsSync|lstatSync|statSync|readFileSync|readdirSync|mkdirSync|mkdtempSync|rmSync|renameSync|writeFileSync|openSync)\((?!\w+\??: )/g) ?? []).toEqual([]);
  });

  it("the instantiator's funnel, catalogJudge(), returns the port it was given", () => {
    expect(funnelCarries(readFileSync(path.join(PACKAGES, "daemon/src/domain/rigspec-instantiator.ts"), "utf8"))).toBe(true);
    expect(funnelCarries("class P { catalogJudge() { return { openrigHome: this.deps.openrigHome }; } }")).toBe(false);
  });

  it("no test-only fallback remains in the production source tree", () => {
    const fallback = files.filter((f) => readFileSync(f, "utf8").includes("TEST_ONLY_FALLBACK_CATALOG_GIT_READS"));
    expect(fallback).toEqual([]);
  });
});

// workspaces-jda9: the domain's fallback is gone, so a guarded function or context that took the port as optional would hand a caller
// that omits it an undefined port (a TypeError at the first git read). The port is required wherever it is declared; nothing else in
// the tests would notice it made optional again, because every caller passes it.
describe("the port is required wherever the domain declares it (workspaces-jda9)", () => {
  const declared = portDeclarations(files.map((f) => ({ name: path.relative(PACKAGES, f), text: readFileSync(f, "utf8") })));
  const where = (d: { file: string; kind: string; in: string }) => `${d.file} ${d.kind} of ${d.in}`;
  const declares = (text: string) => portDeclarations([{ name: "fixture.ts", text }]).map((d) => `${d.kind} of ${d.in}: ${d.optional ? "optional" : "required"}`);

  it("population: every guarded function and context declares the port", () => {
    const names = new Set(declared.map(where));
    for (const known of [
      "daemon/src/domain/skill/skill-catalog.ts param of catalogGitDirs", "daemon/src/domain/skill/skill-catalog.ts param of catalogGitProblem",
      "daemon/src/domain/skill/skill-catalog.ts property of resolveSkillLoadout", "daemon/src/domain/skill/skill-catalog.ts property of reconcileSkillLoadout",
      "daemon/src/domain/host-readiness.ts param of judgeCatalogGit",
      "daemon/src/domain/host-readiness.ts property of HostReadinessService", "daemon/src/domain/profile-resolver.ts property of ResolutionContext",
      "daemon/src/domain/rigspec-instantiator.ts property of PodInstantiatorDeps", "daemon/src/domain/rigspec-instantiator.ts property of catalogJudge",
      "daemon/src/domain/rigspec-preflight.ts property of RigPreflightInput", "daemon/src/domain/rigspec-preflight.ts property of PreflightSpecContext",
    ]) expect(names, known).toContain(known);
  });

  it("none is optional or defaulted", () => {
    expect(declared.filter((d) => d.optional).map((d) => `${where(d)}:${String(d.line)}`)).toEqual([]);
  });

  it("fixtures: a `?`, a default value or an optional parameter is optional; the plain form is required", () => {
    expect(declares("interface C { catalogGitReads?: CatalogRepositoryReads }")).toEqual(["property of C: optional"]);
    expect(declares("interface C { catalogGitReads: CatalogRepositoryReads }")).toEqual(["property of C: required"]);
    expect(declares("function f(root: string, reads: CatalogRepositoryReads = fallback) {}")).toEqual(["param of f: optional"]);
    expect(declares("function f(root: string, reads?: CatalogRepositoryReads) {}")).toEqual(["param of f: optional"]);
    expect(declares("function f(root: string, reads: CatalogRepositoryReads) {}")).toEqual(["param of f: required"]);
    expect(declares("class P { constructor(private deps: { catalogGitReads?: CatalogRepositoryReads }) {} }")).toEqual(["property of P: optional"]);
  });
});

describe("the census reads the syntax tree: one negative fixture per form (verify-sec FAIL at 529d143fe)", () => {
  it("a missing property is a violation; the property with a port reference is not", () => {
    expect(whys("resolveSkillLoadout({ catalogRoot });")).toEqual(["resolveSkillLoadout: no catalogGitReads property, forwarding spread or catalogJudge() funnel"]);
    expect(whys("resolveSkillLoadout({ catalogRoot, catalogGitReads: NODE_CATALOG_GIT_READS });")).toEqual([]);
    expect(whys("resolveSkillLoadout({ catalogRoot, catalogGitReads: input.catalogGitReads });")).toEqual([]);
  });

  it("a comment, or a string, naming catalogGitReads carries nothing", () => {
    expect(whys("resolveSkillLoadout({ catalogRoot /* catalogGitReads */ });")).toHaveLength(1);
    expect(whys("resolveSkillLoadout({ catalogRoot, note: \"catalogGitReads\" });")).toHaveLength(1);
    expect(whys("catalogGitProblem(root /* , catalogGitReads */);")).toEqual(["catalogGitProblem: no argument at position 1, where the port goes"]);
  });

  it("the property with a value that is not a port reference carries nothing", () => {
    expect(whys("resolveSkillLoadout({ catalogRoot, catalogGitReads: undefined });")).toHaveLength(1);
    expect(whys("resolveSkillLoadout({ catalogRoot, catalogGitReads: fakeReads });")).toHaveLength(1);
    expect(whys("catalogGitDirs(root, reads);")).toEqual(["catalogGitDirs: argument 1 is not a port reference (reads)"]);
    expect(whys("catalogGitDirs(root, ctx.catalogGitReads);")).toEqual([]);
  });

  it("an alias, a shorthand property, a callback or a member read of a guarded function is a violation", () => {
    const why = "referenced other than by a direct call, so the call it leads to cannot be checked";
    expect(whys("const load = resolveSkillLoadout; load({ catalogRoot });")).toEqual([`resolveSkillLoadout: ${why}`]);
    expect(whys("register({ resolveSkillLoadout });")).toEqual([`resolveSkillLoadout: ${why}`]);
    expect(whys("register({ load: resolveNodeConfig });")).toEqual([`resolveNodeConfig: ${why}`]);
    expect(whys("contexts.map(resolveNodeConfig);")).toEqual([`resolveNodeConfig: ${why}`]);
    expect(whys("const f = surface.rigPreflight; f({});")).toEqual([`rigPreflight: ${why}`]);
    expect(whys("const C = PodRigInstantiator; new C({});")).toEqual([`PodRigInstantiator: ${why}`]);
  });

  it("declarations, imports, exports and types are not uses", () => {
    expect(whys([
      "import { resolveSkillLoadout, type rigPreflight } from \"./x.js\";",
      "export { resolveNodeConfig } from \"./y.js\";",
      "export function catalogGitDirs(root: string) { return root; }",
      "export class HostReadinessService {}",
      "type R = ReturnType<typeof resolveNodeConfig>;",
      "let svc: PodRigInstantiator;",
      "const deps = { resolveSkillLoadout: 1 };",
      "async function g() { const { rigPreflight } = await import(\"./rigspec-preflight.js\"); }",
    ].join("\n"))).toEqual([]);
  });

  it("a dynamic import renamed on the way in, or a destructure from anything but an import, is an alias", () => {
    const why = "referenced other than by a direct call, so the call it leads to cannot be checked";
    expect(whys("async function g() { const { rigPreflight: pf } = await import(\"./x.js\"); }")).toEqual([`rigPreflight: ${why}`]);
    expect(whys("const { resolveNodeConfig } = surface;")).toEqual([`resolveNodeConfig: ${why}`]);
  });

  it("a spread forwards the port only in the forwarding form or through the funnel", () => {
    expect(whys("rigPreflight({ host: fixedHostEnvironment(), ...opts });")).toHaveLength(1);
    expect(whys("rigPreflight({ host: fixedHostEnvironment(), ...(input.catalogPathJudgeIo ? { catalogPathJudgeIo: input.catalogPathJudgeIo } : {}) });")).toHaveLength(1);
    expect(whys("rigPreflight({ host: fixedHostEnvironment(), ...(input.catalogGitReads ? { catalogGitReads: input.other } : {}) });")).toHaveLength(1);
    expect(whys("rigPreflight({ host: fixedHostEnvironment(), ...(input.catalogGitReads ? { catalogGitReads: input.catalogGitReads } : {}) });")).toEqual([]);
    expect(whys("rigPreflight({ host: fixedHostEnvironment(), ...this.catalogJudge() });")).toEqual([]);
    expect(whys("rigPreflight({ host: fixedHostEnvironment(), ...podInstantiator.catalogJudge?.() });")).toEqual([]);
  });

  it("the port must be written in the call's own object literal: an object variable never carries it (verify-sec, 2nd review)", () => {
    const why = "resolveNodeConfig: argument 0 is not an object literal written in the call";
    expect(whys("function f() { const ctx = { a: 1, catalogGitReads: x.catalogGitReads }; resolveNodeConfig(ctx); }")).toEqual([why]);
    expect(whys("function f(ctx: C) { resolveNodeConfig(ctx); }")).toEqual([why]);
    // the reported form: a port-bearing ctx in a nested block, the call on an outer portless one
    expect(whys("function f() { const ctx = { a: 1 }; { const ctx = { catalogGitReads: x.catalogGitReads }; use(ctx); } resolveNodeConfig(ctx); }")).toEqual([why]);
    expect(whys("function f() { resolveNodeConfig({ ...base, catalogGitReads: x.catalogGitReads }); }")).toEqual([]);
  });

  it("a guarded function imported or exported under another name is an alias (verify-sec, 2nd review)", () => {
    const why = "referenced other than by a direct call, so the call it leads to cannot be checked";
    expect(whys("import { resolveSkillLoadout as load } from \"./x.js\"; load({ catalogRoot });")).toEqual([`resolveSkillLoadout: ${why}`]);
    expect(whys("import { other as resolveSkillLoadout } from \"./x.js\";")).toEqual([`resolveSkillLoadout: ${why}`]);
    expect(whys("export { resolveNodeConfig as resolve } from \"./y.js\";")).toEqual([`resolveNodeConfig: ${why}`]);
    expect(whys("import { resolveSkillLoadout } from \"./x.js\"; resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS });")).toEqual([]);
  });

  it("the composition root must name the adapter: a forwarded port or the funnel is not enough there", () => {
    expect(whys("new PodRigInstantiator({ db, catalogGitReads: NODE_CATALOG_GIT_READS });")).toEqual([]);
    expect(whys("new PodRigInstantiator({ db, catalogGitReads: deps.catalogGitReads });")).toHaveLength(1);
    expect(whys("composePodRigInstantiator({ db, catalogGitReads: NODE_CATALOG_GIT_READS });")).toEqual([]);
    expect(whys("composePodRigInstantiator({ db, catalogGitReads: deps.catalogGitReads });")).toHaveLength(1);
    const adapterFile = "daemon/src/adapters/sqlite-running-name-composition.ts";
    const adapter = (body: string) => portCensus([{ name: adapterFile, text: `function composePodRigInstantiator(deps: any) { return new PodRigInstantiator(${body}); }` }]);
    expect(adapter("{ ...deps, catalogGitReads: deps.catalogGitReads }").violations).toEqual([]);
    expect(adapter("{ ...deps }").violations).toHaveLength(1);
    expect(adapter("{ ...deps, catalogGitReads: other.catalogGitReads }").violations).toHaveLength(1);
    expect(portCensus([{ name: "other.ts", text: "function composePodRigInstantiator(deps: any) { return new PodRigInstantiator({ catalogGitReads: deps.catalogGitReads }); }" }]).violations).toHaveLength(1);
    expect(whys("new HostReadinessService({ ...this.catalogJudge() });")).toHaveLength(1);
    expect(whys("new HostReadinessService({ io });")).toEqual(["HostReadinessService: no catalogGitReads: NODE_CATALOG_GIT_READS property"]);
  });
});
