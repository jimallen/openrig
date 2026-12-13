// workspaces-43k2.50.10 (F315): the context-pack default work context as domain rules. Profile selection, the seat grant, the
// mission/slice request, the legacy default walk, project.yaml install interpretation and the reserved-id collision, each as a
// pure decision over explicit facts. The route keeps the settings and file reads and maps every outcome to its status and words
// (pinned exactly in context-pack-default-work-context-parity.test.ts).
//
// The module is loaded inside each test so that, at a base without it, every rule fails on its own (RED per row).

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ContextPackAtom, ContextPackProfile } from "../src/domain/context-packs/context-pack-types.js";
import type { ProjectInstall } from "../src/domain/context-packs/default-work-context.js";

const MODULE = "../src/domain/context-packs/default-work-context.js";
type Mod = typeof import("../src/domain/context-packs/default-work-context.js");
const load = async (): Promise<Mod> => await import(MODULE) as Mod;

const atom = (id: string, address: string, order: number): ContextPackAtom => ({
  id, address, taxonomy: "world", situations: ["fresh"], purpose: "depth", runtime: "any", order, priority: "core",
});
const profile = (id: string, context: Array<"project" | "mission" | "seat" | "slice">, extra: Partial<ContextPackProfile> = {}): ContextPackProfile => ({
  id, situations: ["fresh"], runtimes: ["claude"], phases: [{ id: "p", context }], ...extra,
});
const BASELINE: ProjectInstall = { intent: "SPEC.md", intentSource: "default", context: [], warnings: [] };

describe("selectContextProfile", () => {
  const profiles = [profile("a", []), profile("b", [], { situations: ["fresh", "handover"], runtimes: ["codex"] })];

  it("no requested id selects nothing", async () => {
    const { selectContextProfile } = await load();
    expect(selectContextProfile({ profiles, requestedId: undefined, situation: "handover", runtime: "codex" })).toEqual({ kind: "selected", profile: undefined });
  });

  it("a requested id that exists and applies is selected", async () => {
    const { selectContextProfile } = await load();
    expect(selectContextProfile({ profiles, requestedId: "b", situation: "handover", runtime: "codex" })).toEqual({ kind: "selected", profile: profiles[1] });
  });

  it("an unknown id is refused with the available ids, in manifest order; none declared is an empty list", async () => {
    const { selectContextProfile } = await load();
    expect(selectContextProfile({ profiles, requestedId: "z", situation: "fresh", runtime: "claude" }))
      .toEqual({ kind: "refuse", refusal: { kind: "profile-not-found", requestedId: "z", availableIds: ["a", "b"] } });
    expect(selectContextProfile({ profiles: undefined, requestedId: "z", situation: "fresh", runtime: "claude" }))
      .toEqual({ kind: "refuse", refusal: { kind: "profile-not-found", requestedId: "z", availableIds: [] } });
  });

  it("situation is checked before runtime", async () => {
    const { selectContextProfile } = await load();
    expect(selectContextProfile({ profiles, requestedId: "a", situation: "handover", runtime: "codex" }))
      .toEqual({ kind: "refuse", refusal: { kind: "profile-situation-mismatch", profileId: "a", situation: "handover" } });
    expect(selectContextProfile({ profiles, requestedId: "a", situation: "fresh", runtime: "codex" }))
      .toEqual({ kind: "refuse", refusal: { kind: "profile-runtime-mismatch", profileId: "a", runtime: "codex" } });
  });
});

describe("isBoundedSegment", () => {
  it("accepts one bounded token and nothing that could walk a tree", async () => {
    const { isBoundedSegment } = await load();
    expect(["a", "A9", "r-1.x_y", "a".repeat(64)].map(isBoundedSegment)).toEqual([true, true, true, true]);
    expect(["", ".", "..", "-a", ".a", "a/b", "a\\b", "a b", "a".repeat(65)].map(isBoundedSegment)).toEqual(Array(9).fill(false));
  });
});

describe("decideSeatContext", () => {
  it("no rig and no seat is no grant", async () => {
    const { decideSeatContext } = await load();
    expect(decideSeatContext({ rig: undefined, seat: undefined })).toEqual({ kind: "absent" });
  });

  it("one of the pair, an empty value, or an unbounded segment is refused", async () => {
    const { decideSeatContext } = await load();
    for (const [rig, seat] of [["r", undefined], [undefined, "s"], ["", "s"], ["r", ".."], ["../x", "s"]] as const) {
      expect(decideSeatContext({ rig, seat })).toEqual({ kind: "refuse", refusal: { kind: "invalid-seat-params" } });
    }
  });

  it("a valid pair grants the seat and adds the LEARNED atom with seat/default provenance", async () => {
    const { decideSeatContext } = await load();
    expect(decideSeatContext({ rig: "r1", seat: "s1" })).toEqual({
      kind: "granted",
      rig: "r1",
      seat: "s1",
      atoms: [{
        id: "profile-seat-learned", address: "seat:LEARNED.md", taxonomy: "lore", situations: ["fresh"],
        purpose: "width", runtime: "any", order: 1, priority: "core",
      }],
      meta: [["profile-seat-learned", { altitude: "seat", source: "default" }]],
    });
  });
});

describe("decideWorkContextRequest", () => {
  const work = profile("w", ["project"]);
  const seatOnly = profile("s", ["seat"]);
  const all = profile("all", ["seat", "slice"]);

  it("a profile needing seat context without a seat grant is refused first", async () => {
    const { decideWorkContextRequest } = await load();
    expect(decideWorkContextRequest({ profile: all, seatGranted: false, mission: undefined, slice: "..", })).toEqual({ kind: "refuse", refusal: { kind: "profile-needs-seat", profileId: "all" } });
    expect(decideWorkContextRequest({ profile: seatOnly, seatGranted: true, mission: undefined, slice: undefined })).toEqual({ kind: "no-mission" });
  });

  it("a profile needing project, mission or slice context needs both mission and slice, before every other check", async () => {
    const { decideWorkContextRequest } = await load();
    for (const context of ["project", "mission", "slice"] as const) {
      const p = profile(`p-${context}`, [context]);
      for (const [mission, slice] of [[undefined, undefined], ["m", undefined], [undefined, ".."], ["", "s"]] as const) {
        expect(decideWorkContextRequest({ profile: p, seatGranted: true, mission, slice })).toEqual({ kind: "refuse", refusal: { kind: "profile-needs-work", profileId: p.id } });
      }
    }
    expect(decideWorkContextRequest({ profile: work, seatGranted: false, mission: "m", slice: "s" })).toEqual({ kind: "mission", mission: "m", slice: "s" });
  });

  it("a slice without a mission is mission-required, before the slice's own segment check", async () => {
    const { decideWorkContextRequest } = await load();
    expect(decideWorkContextRequest({ profile: undefined, seatGranted: false, mission: undefined, slice: ".." })).toEqual({ kind: "refuse", refusal: { kind: "mission-required" } });
  });

  it("an invalid slice is named before an invalid mission", async () => {
    const { decideWorkContextRequest } = await load();
    expect(decideWorkContextRequest({ profile: undefined, seatGranted: false, mission: "..", slice: ".." })).toEqual({ kind: "refuse", refusal: { kind: "invalid-slice" } });
    expect(decideWorkContextRequest({ profile: undefined, seatGranted: false, mission: "..", slice: "s" })).toEqual({ kind: "refuse", refusal: { kind: "invalid-mission" } });
    expect(decideWorkContextRequest({ profile: undefined, seatGranted: false, mission: "", slice: undefined })).toEqual({ kind: "refuse", refusal: { kind: "invalid-mission" } });
  });

  it("no mission is no work context; a valid mission carries its optional slice", async () => {
    const { decideWorkContextRequest } = await load();
    expect(decideWorkContextRequest({ profile: undefined, seatGranted: false, mission: undefined, slice: undefined })).toEqual({ kind: "no-mission" });
    expect(decideWorkContextRequest({ profile: undefined, seatGranted: false, mission: "m", slice: undefined })).toEqual({ kind: "mission", mission: "m", slice: undefined });
  });
});

describe("decideMissionWalk", () => {
  const plain = [atom("w", "walk.md#x", 1)];

  it("mission alone with no authored project:/mission: atom and no profile is slice-required", async () => {
    const { decideMissionWalk } = await load();
    expect(decideMissionWalk({ atoms: plain, profile: undefined, slice: undefined, situation: "fresh" })).toEqual({ kind: "refuse", refusal: { kind: "slice-required" } });
  });

  it("mission alone is a mission-root grant when the pack authors a project: or mission: atom, or a profile is selected", async () => {
    const { decideMissionWalk } = await load();
    for (const address of ["project:X.md", "mission:Y.md"]) {
      expect(decideMissionWalk({ atoms: [...plain, atom("a", address, 2)], profile: undefined, slice: undefined, situation: "handover" })).toEqual({ kind: "mission-root" });
    }
    expect(decideMissionWalk({ atoms: [...plain, atom("a", "seat:X.md", 2)], profile: undefined, slice: undefined, situation: "fresh" })).toEqual({ kind: "refuse", refusal: { kind: "slice-required" } });
    expect(decideMissionWalk({ atoms: plain, profile: profile("p", []), slice: undefined, situation: "fresh" })).toEqual({ kind: "mission-root" });
  });

  it("the default walk is fresh only", async () => {
    const { decideMissionWalk } = await load();
    expect(decideMissionWalk({ atoms: plain, profile: undefined, slice: "s", situation: "handover" })).toEqual({ kind: "refuse", refusal: { kind: "legacy-default-fresh-only" } });
    expect(decideMissionWalk({ atoms: plain, profile: undefined, slice: "s", situation: "post-compaction" })).toEqual({ kind: "refuse", refusal: { kind: "legacy-default-fresh-only" } });
    expect(decideMissionWalk({ atoms: plain, profile: undefined, slice: "s", situation: "fresh" })).toEqual({ kind: "default-walk", slice: "s" });
  });
});

describe("decideLegacyWorkspace", () => {
  it("the default walk needs slices_root to be <workspace.root>/missions, compared after resolution", async () => {
    const { decideLegacyWorkspace } = await load();
    expect(decideLegacyWorkspace({ slicesRoot: "/w/missions/", resolvedSlicesRoot: "/w/missions", resolvedMissionsRoot: "/w/missions" })).toEqual({ kind: "proceed" });
    expect(decideLegacyWorkspace({ slicesRoot: "/x", resolvedSlicesRoot: "/x", resolvedMissionsRoot: "/w/missions" }))
      .toEqual({ kind: "refuse", refusal: { kind: "legacy-workspace-required", slicesRoot: "/x" } });
  });
});

describe("isRelativeMarkdownAddress", () => {
  it("accepts a relative .md or .markdown address, any case, with or without a fragment", async () => {
    const { isRelativeMarkdownAddress } = await load();
    expect(["A.md", "docs/B.MD", "c.markdown", "d.md#section"].map(isRelativeMarkdownAddress)).toEqual([true, true, true, true]);
  });

  it("refuses absolute, dot, empty-segment, non-Markdown and non-string values", async () => {
    const { isRelativeMarkdownAddress } = await load();
    expect(["/a.md", "../a.md", "./a.md", "a//b.md", "a\\..\\b.md", "a.txt", "", "#frag", 7, null, undefined, ["a.md"]].map(isRelativeMarkdownAddress))
      .toEqual(Array(12).fill(false));
  });
});

describe("interpretProjectInstall", () => {
  const INTENT_WARNING = "project.yaml: optional install.intent must be a relative Markdown address; ignored the invalid value and kept the baseline work install.";
  const CONTEXT_WARNING = "project.yaml: optional install.context must be a list of relative Markdown addresses; ignored the invalid value and kept the baseline work install.";

  it("no project.yaml, an empty document, a scalar or an install that is not a map keep the baseline silently", async () => {
    const { interpretProjectInstall } = await load();
    for (const manifest of [{ kind: "absent" }, { kind: "parsed", value: null }, { kind: "parsed", value: "text" }, { kind: "parsed", value: { install: 5 } }, { kind: "parsed", value: [1] }] as const) {
      expect(interpretProjectInstall(manifest)).toEqual(BASELINE);
    }
  });

  it("a valid intent and context are taken, with manifest provenance for the intent", async () => {
    const { interpretProjectInstall } = await load();
    expect(interpretProjectInstall({ kind: "parsed", value: { install: { intent: "I.md", context: ["A.md", "B.md"] } } }))
      .toEqual({ intent: "I.md", intentSource: "manifest", context: ["A.md", "B.md"], warnings: [] });
  });

  it("an invalid intent and an invalid context each warn once, intent first, and keep the baseline", async () => {
    const { interpretProjectInstall } = await load();
    expect(interpretProjectInstall({ kind: "parsed", value: { install: { intent: null, context: ["A.md", "/B.md"] } } }))
      .toEqual({ ...BASELINE, warnings: [INTENT_WARNING, CONTEXT_WARNING] });
    expect(interpretProjectInstall({ kind: "parsed", value: { install: { context: "A.md" } } })).toEqual({ ...BASELINE, warnings: [CONTEXT_WARNING] });
    expect(interpretProjectInstall({ kind: "parsed", value: { install: { intent: "I.txt" } } })).toEqual({ ...BASELINE, warnings: [INTENT_WARNING] });
  });

  it("an empty context list is valid and adds nothing", async () => {
    const { interpretProjectInstall } = await load();
    expect(interpretProjectInstall({ kind: "parsed", value: { install: { context: [] } } })).toEqual(BASELINE);
  });
});

describe("composeDefaultWorkContext", () => {
  const pack = [atom("w", "walk.md#x", 3), atom("v", "walk.md#y", 7)];
  const install: ProjectInstall = { intent: "I.md", intentSource: "manifest", context: ["A.md", "B.md"], warnings: [] };
  const fresh = (id: string, address: string, order: number, purpose: "depth" | "width", requires?: string): ContextPackAtom => ({
    id, address, taxonomy: "mission", situations: ["fresh"], purpose, runtime: "any", order, ...(requires ? { requires: [requires] } : {}), priority: "core",
  });

  it("legacy path: the walk is appended after the highest-ordered pack atom, each atom requiring the one before", async () => {
    const { composeDefaultWorkContext } = await load();
    const decision = composeDefaultWorkContext({ atoms: pack, profile: undefined, slice: "s-1", install });
    expect(decision).toEqual({
      kind: "compose",
      atoms: [
        ...pack,
        fresh("legacy-default-project-spec", "project:I.md", 8, "depth"),
        fresh("legacy-default-project-context-1", "project:A.md", 9, "depth", "legacy-default-project-spec"),
        fresh("legacy-default-project-context-2", "project:B.md", 10, "depth", "legacy-default-project-context-1"),
        fresh("legacy-default-mission-spec", "mission:SPEC.md", 11, "depth", "legacy-default-project-context-2"),
        fresh("legacy-default-slice-spec", "mission:slices/s-1/SPEC.md", 12, "depth", "legacy-default-mission-spec"),
      ],
      contextAtoms: {},
      meta: [
        ["legacy-default-project-spec", { altitude: "project", source: "manifest" }],
        ["legacy-default-project-context-1", { altitude: "project", source: "manifest" }],
        ["legacy-default-project-context-2", { altitude: "project", source: "manifest" }],
        ["legacy-default-mission-spec", { altitude: "mission", source: "default" }],
        ["legacy-default-slice-spec", { altitude: "slice", source: "default" }],
      ],
    });
  });

  it("profile path: the pack's atoms are untouched and the work context goes to the profile's context slots", async () => {
    const { composeDefaultWorkContext } = await load();
    const decision = composeDefaultWorkContext({ atoms: pack, profile: profile("p", ["project"]), slice: "s-1", install: { ...BASELINE, context: [] } });
    expect(decision).toEqual({
      kind: "compose",
      atoms: pack,
      contextAtoms: {
        project: [fresh("profile-project-spec", "project:SPEC.md", 8, "depth")],
        mission: [
          fresh("profile-mission-spec", "mission:SPEC.md", 9, "depth", "profile-project-spec"),
          fresh("profile-mission-arrangement", "mission:mission.yaml", 10, "width"),
          fresh("profile-mission-progress", "mission:PROGRESS.md", 11, "width"),
        ],
        slice: [
          fresh("profile-slice-spec", "mission:slices/s-1/SPEC.md", 10, "depth", "profile-mission-spec"),
          fresh("profile-slice-progress", "mission:slices/s-1/PROGRESS.md", 11, "width"),
        ],
      },
      meta: [
        ["profile-project-spec", { altitude: "project", source: "default" }],
        ["profile-mission-spec", { altitude: "mission", source: "default" }],
        ["profile-slice-spec", { altitude: "slice", source: "default" }],
        ["profile-mission-arrangement", { altitude: "mission", source: "default" }],
        ["profile-mission-progress", { altitude: "mission", source: "default" }],
        ["profile-slice-progress", { altitude: "slice", source: "default" }],
      ],
    });
  });

  it("a pack atom holding any reserved default id of the active prefix is refused, naming the first in walk order", async () => {
    const { composeDefaultWorkContext } = await load();
    const clash = [...pack, atom("legacy-default-slice-spec", "walk.md#z", 1), atom("legacy-default-project-context-2", "walk.md#q", 2)];
    expect(composeDefaultWorkContext({ atoms: clash, profile: undefined, slice: "s", install }))
      .toEqual({ kind: "refuse", refusal: { kind: "default-atom-conflict", atomId: "legacy-default-project-context-2" } });
    expect(composeDefaultWorkContext({ atoms: [...pack, atom("profile-mission-spec", "walk.md#z", 1)], profile: profile("p", []), slice: "s", install }))
      .toEqual({ kind: "refuse", refusal: { kind: "default-atom-conflict", atomId: "profile-mission-spec" } });
  });

  it("only the walk's own ids are reserved: the profile's extra atoms and the other prefix are not", async () => {
    const { composeDefaultWorkContext } = await load();
    for (const id of ["profile-mission-progress", "profile-seat-learned", "profile-slice-spec"]) {
      expect(composeDefaultWorkContext({ atoms: [...pack, atom(id, "walk.md#z", 1)], profile: undefined, slice: "s", install }).kind).toBe("compose");
    }
    expect(composeDefaultWorkContext({ atoms: [...pack, atom("legacy-default-slice-spec", "walk.md#z", 1)], profile: profile("p", []), slice: "s", install }).kind).toBe("compose");
    expect(composeDefaultWorkContext({ atoms: [...pack, atom("profile-mission-progress", "walk.md#z", 1)], profile: profile("p", []), slice: "s", install }).kind).toBe("compose");
  });
});

describe("the context's published contract and the route's delegation", () => {
  const daemon = fileURLToPath(new URL("..", import.meta.url));
  const read = (path: string) => readFileSync(join(daemon, path), "utf8");

  it("ports.ts publishes the operations and their types", async () => {
    const ports = await import("../src/domain/context-packs/ports.js") as Record<string, unknown>;
    const mod = await load();
    for (const name of ["selectContextProfile", "decideSeatContext", "decideWorkContextRequest", "decideMissionWalk", "decideLegacyWorkspace", "interpretProjectInstall", "composeDefaultWorkContext"] as const) {
      expect(ports[name]).toBe(mod[name]);
    }
  });

  it("the route calls each decision and no longer holds the rules", () => {
    const route = read("src/routes/context-packs.ts");
    for (const op of ["selectContextProfile(", "decideSeatContext(", "decideWorkContextRequest(", "decideMissionWalk(", "decideLegacyWorkspace(", "interpretProjectInstall(", "composeDefaultWorkContext("]) {
      expect(route).toContain(op);
    }
    for (const rule of ["SEGMENT", "function isRelativeMarkdownAddress", "requiredProfileContext", "hasAuthoredWorkAtom", "idPrefix", "maxOrder", "profile-mission-arrangement", "profile-seat-learned", ".situations.includes(", ".runtimes.includes("]) {
      expect(route).not.toContain(rule);
    }
  });

  it("the domain module imports no Node I/O, no YAML parser, no settings and no adapter", () => {
    const source = read("src/domain/context-packs/default-work-context.ts");
    const imports = [...source.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const target of imports) {
      expect(target).not.toMatch(/^node:(fs|child_process|net|http|https|os)/);
      expect(target).not.toMatch(/^(yaml|hono)$|adapters\/|settings/);
    }
  });
});
