// workspaces-je62: the managed skill catalog's reader puts its file questions to the domain's CatalogTreeReads port instead of reading
// the disk. These rows drive the domain with an in-memory tree (helpers/catalog-tree-fake.ts) and an in-memory repository
// (helpers/catalog-repository-fake.ts): no disk, no git. What the answers MEAN stays the domain's: a link in a skill folder is refused,
// a catalog root must be a real folder, a skill is a folder with a SKILL.md. The node adapter's answers are checked against the real
// disk in skill-catalog-tree-reads-adapter.test.ts.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  inspectSkillDirectory, listPluginSkillNames, readProjectSkillSelection, readSystemSkillSelection, resolvePluginSkills, resolveSkillLoadout,
} from "../src/domain/skill/skill-catalog.js";
import { catalogReadsOver } from "./helpers/catalog-repository-fake.js";
import { fakeTree } from "./helpers/catalog-tree-fake.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { must } from "./helpers/must.js";

const skill = (name: string) => `---\nname: ${name}\ndescription: Use when testing the tree reader.\n---\n\n# ${name}\n`;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

describe("a skill folder is inspected through the tree port (workspaces-je62)", () => {
  it("every file's hash, listed in byte order, and a digest over names, modes and hashes", () => {
    const tree = fakeTree({
      "/s": { kind: "dir" }, "/s/b.md": { kind: "file", text: "B" }, "/s/a.md": { kind: "file", text: "A", mode: 0o600 },
      "/s/sub": { kind: "dir" }, "/s/sub/c.md": { kind: "file", text: "C" },
    });
    const { files, digest } = inspectSkillDirectory(tree, "/s");
    expect(Object.keys(files)).toEqual(["a.md", "b.md", "sub/c.md"]);
    expect(files["a.md"]).toBe(sha("A"));
    const NUL = String.fromCharCode(0);
    const row = (name: string, mode: string, text: string) => [name, mode, sha(text)].join(NUL);
    const expected = sha([row("a.md", "600", "A"), row("b.md", "644", "B"), row("sub/c.md", "644", "C")].join("\n"));
    expect(digest).toBe(expected);
  });

  it("a file mode that differs changes the digest; the same bytes with another mode are another skill", () => {
    const at = (mode: number) => inspectSkillDirectory(fakeTree({ "/s": { kind: "dir" }, "/s/a.md": { kind: "file", text: "A", mode } }), "/s").digest;
    expect(at(0o644)).not.toBe(at(0o600));
  });

  it("a link anywhere in the folder is refused, naming it; so is a root that is a link, a file, or neither", () => {
    expect(() => inspectSkillDirectory(fakeTree({ "/s": { kind: "dir" }, "/s/l": { kind: "link", to: "/elsewhere" } }), "/s"))
      .toThrow("symlink is not allowed in a managed skill: /s/l");
    expect(() => inspectSkillDirectory(fakeTree({ "/s": { kind: "link", to: "/t" }, "/t": { kind: "dir" } }), "/s"))
      .toThrow("managed skill target must be a real directory, not a symlink or file: /s");
    expect(() => inspectSkillDirectory(fakeTree({ "/s": { kind: "file", text: "x" } }), "/s")).toThrow(/must be a real directory/);
    expect(() => inspectSkillDirectory(fakeTree({ "/s": { kind: "dir" }, "/s/sock": { kind: "other" } }), "/s"))
      .toThrow("unsupported filesystem entry in a managed skill: /s/sock");
  });

  it("a folder that is not there is the tree's own error, not an empty skill", () => {
    expect(() => inspectSkillDirectory(fakeTree({}), "/missing")).toThrow(/ENOENT/);
  });
});

describe("the selections are read through the tree port (workspaces-je62)", () => {
  it("no catalog.yaml and no project.yaml: nothing selected, and nothing else read", () => {
    const tree = fakeTree({});
    expect([readSystemSkillSelection(tree, "/cat"), readProjectSkillSelection(tree, "/proj")]).toEqual([[], []]);
    expect(tree.asked).toEqual(["pathExists /cat/catalog.yaml", "pathExists /proj/project.yaml"]);
  });

  it("the system list of a catalog.yaml with the right schema; a wrong schema and invalid YAML are refused, naming the file", () => {
    const body = (schema: string) => `schema: ${schema}\nsystem:\n  - alpha\n  - beta\n`;
    expect(readSystemSkillSelection(fakeTree({ "/cat/catalog.yaml": { kind: "file", text: body("openrig.skill-catalog/v1") } }), "/cat")).toEqual(["alpha", "beta"]);
    expect(() => readSystemSkillSelection(fakeTree({ "/cat/catalog.yaml": { kind: "file", text: body("other/v9") } }), "/cat")).toThrow(/\/cat\/catalog\.yaml must declare schema/);
    expect(() => readSystemSkillSelection(fakeTree({ "/cat/catalog.yaml": { kind: "file", text: "a: [unclosed" } }), "/cat")).toThrow(/\/cat\/catalog\.yaml is not valid YAML/);
  });

  it("the project's install.skills; install that is not an object is refused", () => {
    const at = (text: string) => fakeTree({ "/p/project.yaml": { kind: "file", text } });
    expect(readProjectSkillSelection(at("install:\n  skills:\n    - one\n"), "/p")).toEqual(["one"]);
    expect(readProjectSkillSelection(at("name: x\n"), "/p")).toEqual([]);
    expect(() => readProjectSkillSelection(at("install: nope\n"), "/p")).toThrow("/p/project.yaml install must be a YAML object");
  });
});

describe("a plugin's skills are found through the tree port (workspaces-je62)", () => {
  const plugin = () => fakeTree({
    "/pl": { kind: "dir" }, "/pl/.claude-plugin": { kind: "dir" }, "/pl/.claude-plugin/plugin.json": { kind: "file", text: JSON.stringify({ version: "1.2" }) },
    "/pl/skills": { kind: "dir" },
    "/pl/skills/zeta": { kind: "dir" }, "/pl/skills/zeta/SKILL.md": { kind: "file", text: skill("zeta") },
    "/pl/skills/alpha": { kind: "dir" }, "/pl/skills/alpha/SKILL.md": { kind: "file", text: skill("alpha") },
    "/pl/skills/nofile": { kind: "dir" },
    "/pl/skills/readme.txt": { kind: "file", text: "not a skill folder" },
  });

  it("each skill folder with a SKILL.md, by its frontmatter name in byte order, with the plugin's version in the revision", () => {
    const { entries, warnings } = resolvePluginSkills({ tree: plugin(), pluginId: "core", pluginRoot: "/pl", runtime: "claude-code" });
    expect(entries.map((e) => [e.id, e.revision])).toEqual([["alpha", "plugin:core@1.2"], ["zeta", "plugin:core@1.2"]]);
    expect(warnings).toEqual([]);
    expect(listPluginSkillNames(plugin(), "/pl")).toEqual(["alpha", "zeta"]);
  });

  it("a plugin that has no manifest for this runtime does not apply to it", () => {
    expect(resolvePluginSkills({ tree: plugin(), pluginId: "core", pluginRoot: "/pl", runtime: "codex" }).entries).toEqual([]);
  });

  it("a skill folder that cannot be read is skipped with a warning, the others still returned", () => {
    const tree = fakeTree({
      "/pl": { kind: "dir" }, "/pl/.claude-plugin": { kind: "dir" }, "/pl/.claude-plugin/plugin.json": { kind: "file", text: "{}" },
      "/pl/skills": { kind: "dir" },
      "/pl/skills/good": { kind: "dir" }, "/pl/skills/good/SKILL.md": { kind: "file", text: skill("good") },
      "/pl/skills/bad": { kind: "dir" }, "/pl/skills/bad/SKILL.md": { kind: "file", text: "no frontmatter\n" },
    });
    const { entries, warnings } = resolvePluginSkills({ tree, pluginId: "core", pluginRoot: "/pl", runtime: "claude-code" });
    expect(entries.map((e) => e.id)).toEqual(["good"]);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("plugin_skill_skipped: plugin core skill at /pl/skills/bad");
  });
});

describe("the catalog is scanned through both ports, and no disk (workspaces-je62)", () => {
  const ROOT = "/repo/skills";
  const catalogTree = (extra: Record<string, import("./helpers/catalog-tree-fake.js").FakeNode> = {}) => fakeTree({
    [ROOT]: { kind: "dir" },
    [`${ROOT}/catalog.yaml`]: { kind: "file", text: "schema: openrig.skill-catalog/v1\nsystem:\n  - alpha\n" },
    [`${ROOT}/alpha`]: { kind: "dir" }, [`${ROOT}/alpha/SKILL.md`]: { kind: "file", text: skill("alpha") },
    ...extra,
  });
  const resolve = (tree: ReturnType<typeof fakeTree>, git = catalogReadsOver({ root: "/repo", head: "h1" })) => resolveSkillLoadout({ pathJudgeIo: NODE_PATH_JUDGE_IO,
    catalogRoot: ROOT, rootVerdict: { kind: "protected" }, gitProblem: null, catalogGitReads: git, catalogTreeReads: tree,
  });

  it("a clean catalog selects its system skill, with the revision git named", () => {
    const result = resolve(catalogTree());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.loadout.entries.map((e) => [e.id, e.revision, e.selectedBy])).toEqual([["alpha", "h1", ["system"]]]);
  });

  it("a catalog root that is a link is refused as unavailable, naming it", () => {
    const tree = fakeTree({ [ROOT]: { kind: "link", to: "/elsewhere" }, "/elsewhere": { kind: "dir" }, [`${ROOT}/catalog.yaml`]: { kind: "file", text: "schema: openrig.skill-catalog/v1\nsystem: [alpha]\n" } });
    const result = resolve(tree);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(must(result.errors[0]).message).toBe(`managed skill catalog root must be a real directory, not a symlink: ${ROOT}`);
  });

  it("a skill folder swapped for a link after the listing is refused, naming it; a folder without a SKILL.md is not a skill", () => {
    const linked = resolve(catalogTree({ [`${ROOT}/ln`]: { kind: "link", to: `${ROOT}/alpha`, listedAsFolder: true } }));
    expect(linked.ok).toBe(false);
    if (!linked.ok) expect(must(linked.errors[0]).message).toBe(`symlinked skill directories are not allowed: ${ROOT}/ln`);
    const bare = resolve(catalogTree({ [`${ROOT}/empty`]: { kind: "dir" } }));
    expect(bare.ok && bare.loadout.entries.map((e) => e.id)).toEqual(["alpha"]);
  });

  it("a skill folder git calls dirty is skipped, named, and none of its files is read", () => {
    const git = catalogReadsOver({ root: "/repo", head: "h1", changedPaths: ["skills/alpha/SKILL.md"] });
    const tree = catalogTree();
    const result = resolve(tree, git);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.loadout.entries).toEqual([]);
      expect(result.loadout.skipped?.map((s) => [s.id, s.message.split(":")[0]])).toEqual([["alpha", "selected_skill_skipped"]]);
    }
    expect(tree.asked.some((q) => q.startsWith("readBytes"))).toBe(false);
  });

  it("two folders that declare one skill name are refused, naming both", () => {
    const result = resolve(catalogTree({ [`${ROOT}/alpha2`]: { kind: "dir" }, [`${ROOT}/alpha2/SKILL.md`]: { kind: "file", text: skill("alpha") } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(must(result.errors[0]).message).toContain("duplicate managed skill identity 'alpha'");
  });
});
