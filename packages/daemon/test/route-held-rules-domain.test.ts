// workspaces-43k2.61 (G10): the smaller business rules that were held only by routes or the composition root, now owned by their
// domain contexts. One describe per rule; each calls the domain operation directly with in-memory fakes (no HTTP, no fs, no db).
import { describe, it, expect } from "vitest";
import { resolveLibraryAddress } from "../src/domain/context-packs/library-address.js";
import type { ContextPackEntry } from "../src/domain/context-packs/context-pack-types.js";
import { bindingLookupTarget, bindingWriteTarget, bindsCanonicalTarget, effectiveBinding, type CanonicalScopeTarget } from "../src/domain/rig-mode/binding-target.js";
import type { OperatorContextScope } from "../src/domain/rig-mode/rig-mode-types.js";
import { isSliceScope } from "../src/domain/proof/judgments.js";
import { isMaterialHealthRecord } from "../src/domain/health/health-projection.js";
import { admitQueueDestination, type QueueDestinationAdmissionPorts } from "../src/domain/queue/ports.js";

function pack(relativePath: string, files: string[]): ContextPackEntry {
  return {
    id: `context-pack:${relativePath}:1`, kind: "context-pack", name: relativePath, version: "1", purpose: null, taxonomy: "world",
    sourceType: "builtin", sourcePath: `/packs/${relativePath}`, relativePath, updatedAt: "2026-12-14T00:00:00.000Z",
    manifestEstimatedTokens: null, derivedEstimatedTokens: 0,
    files: files.map((path) => ({ path, role: "doc", summary: null, absolutePath: `/packs/${relativePath}/${path}`, bytes: 1, estimatedTokens: 1 })),
  };
}

describe("F404 resolveLibraryAddress: the library decides the pack/file split", () => {
  const library = [pack("worlds/demo", ["intro.md", "deep/notes.md"]), pack("solo", ["a.md"])];

  it("splits at the longest pack ref that is a segment prefix, keeping the rest as the file path", () => {
    const r = resolveLibraryAddress(library, "worlds/demo/deep/notes.md");
    expect(r.kind).toBe("found");
    if (r.kind === "found") {
      expect(r.entry.relativePath).toBe("worlds/demo");
      expect(r.filePath).toBe("deep/notes.md");
      expect(r.file.path).toBe("deep/notes.md");
    }
  });

  it("prefers the longer pack ref when two packs are segment prefixes", () => {
    const nested = [pack("a", ["b/c.md"]), pack("a/b", ["c.md"])];
    const r = resolveLibraryAddress(nested, "a/b/c.md");
    expect(r.kind === "found" && r.entry.relativePath).toBe("a/b");
  });

  it("matches on segment boundaries only, never a partial segment", () => {
    expect(resolveLibraryAddress(library, "worlds/dem/intro.md").kind).toBe("pack_not_found");
    expect(resolveLibraryAddress(library, "worlds/demox/intro.md").kind).toBe("pack_not_found");
  });

  it("refuses a ref no pack prefixes, a bare pack, and a file the pack does not declare", () => {
    expect(resolveLibraryAddress(library, "nowhere/intro.md")).toEqual({ kind: "pack_not_found" });
    expect(resolveLibraryAddress(library, "solo")).toEqual({ kind: "pack_not_found" });
    const bare = resolveLibraryAddress(library, "solo/");
    expect(bare.kind === "missing_file_path" && bare.entry.relativePath).toBe("solo");
    const missing = resolveLibraryAddress(library, "solo/b.md");
    expect(missing.kind === "file_not_in_pack" && missing.filePath).toBe("b.md");
  });
});

interface Resolved { resolvedScope: OperatorContextScope; id: string }

describe("F405 rig-mode binding targets and effective precedence", () => {
  const calls: [OperatorContextScope, string | null][] = [];
  const canonical: CanonicalScopeTarget = { target: (scope, qualifier) => { calls.push([scope, qualifier]); return `canon:${qualifier ?? "null"}`; } };
  const refusing: CanonicalScopeTarget = { target: () => { throw new Error("use project/mission[/slice-id] qualifier"); } };

  it("only the deliberate operating-posture modes bind the canonical target", () => {
    expect(bindsCanonicalTarget("human-led")).toBe(true);
    expect(bindsCanonicalTarget("delegated")).toBe(true);
    for (const mode of ["sleep", "desk", "mobile", "away", "focus", "debug", undefined, 7]) expect(bindsCanonicalTarget(mode)).toBe(false);
  });

  it("a delegated write on an alias binds the canonical target; a desk write binds the qualifier as given", () => {
    expect(bindingWriteTarget("delegated", "rig", "alias", canonical)).toEqual({ ok: true, qualifier: "canon:alias" });
    expect(bindingWriteTarget("desk", "rig", "alias", canonical)).toEqual({ ok: true, qualifier: "alias" });
    expect(bindingWriteTarget("desk", "rig", "alias", undefined)).toEqual({ ok: true, qualifier: "alias" });
  });

  it("a canonical-only write without the service, or with a refused qualifier, is refused", () => {
    expect(bindingWriteTarget("human-led", "rig", "alias", undefined)).toEqual({ ok: false, code: "operating_posture_unavailable" });
    expect(bindingWriteTarget("human-led", "mission", "p", refusing)).toEqual({ ok: false, code: "scope_unresolved", hint: "Error: use project/mission[/slice-id] qualifier" });
  });

  it("a read or delete takes the literal binding when it exists, else the canonical target's", () => {
    calls.length = 0;
    expect(bindingLookupTarget("project", "p1", true, canonical)).toEqual({ ok: true, qualifier: "p1" });
    expect(calls).toEqual([]);
    expect(bindingLookupTarget("project", "p1", false, canonical)).toEqual({ ok: true, qualifier: "canon:p1" });
    expect(calls).toEqual([["project", "p1"]]);
    expect(bindingLookupTarget("project", "p1", false, undefined)).toEqual({ ok: true, qualifier: "p1" });
    expect(bindingLookupTarget("project", "p1", false, refusing)).toEqual({ ok: false, code: "scope_unresolved", hint: "Error: use project/mission[/slice-id] qualifier" });
  });

  it("the canonical effective binding wins only when strictly more specific, or when the raw one found nothing", () => {
    const rig: Resolved = { resolvedScope: "rig", id: "raw" };
    const project: Resolved = { resolvedScope: "project", id: "canonical" };
    const rigToo: Resolved = { resolvedScope: "rig", id: "canonical-rig" };
    expect(effectiveBinding(rig, project)?.id).toBe("canonical");
    expect(effectiveBinding(project, rig)?.id).toBe("canonical");
    expect(effectiveBinding(rig, rigToo)?.id).toBe("raw");
    expect(effectiveBinding(null, rig)?.id).toBe("raw");
    expect(effectiveBinding(rig, null)?.id).toBe("raw");
    expect(effectiveBinding(null, null)).toBeNull();
  });
});

describe("F406 isSliceScope: one predicate for the proof read route and recordJudgment", () => {
  it("a directory inside a slices folder is a slice; anything else is not", () => {
    expect(isSliceScope("/p/missions/m1/slices/s1")).toBe(true);
    expect(isSliceScope("/p/missions/m1")).toBe(false);
    expect(isSliceScope("/p/missions/m1/slices")).toBe(false);
    expect(isSliceScope("/p/missions/m1/slices-old/s1")).toBe(false);
  });
});

describe("F413 isMaterialHealthRecord: what health reaches a person's attention", () => {
  it("info is never material", () => {
    expect(isMaterialHealthRecord({ severity: "info" })).toBe(false);
    expect(isMaterialHealthRecord({ severity: "info", ceremony: { stage: "confirmed" } })).toBe(false);
  });

  it("a warning with no ceremony, or a confirmed or cleared one, is material", () => {
    expect(isMaterialHealthRecord({ severity: "warning" })).toBe(true);
    expect(isMaterialHealthRecord({ severity: "warning", ceremony: { stage: "confirmed" } })).toBe(true);
    expect(isMaterialHealthRecord({ severity: "warning", ceremony: { stage: "cleared" } })).toBe(true);
  });

  it("a warning whose ceremony still awaits diagnosis, or is indeterminate, is not", () => {
    expect(isMaterialHealthRecord({ severity: "warning", ceremony: { stage: "needs-diagnosis" } })).toBe(false);
    expect(isMaterialHealthRecord({ severity: "warning", ceremony: { stage: "indeterminate" } })).toBe(false);
  });
});

describe("F414 admitQueueDestination: the queue's admission rule", () => {
  const ports = (rigs: string[], humans: { entityId: string; address: string }[] | null): QueueDestinationAdmissionPorts => ({
    loadHumanRegistry: () => humans === null
      ? { ok: false, error: "none", noHumans: true }
      : { ok: true, entities: humans.map((h) => ({ entityId: h.entityId, class: "human" as const, displayName: h.entityId, address: h.address, connectorBindings: [], prefs: { deliveryClass: "B" as const } })) },
    rigNamed: (name) => rigs.includes(name),
  });

  it("admits a canonical ref when a rig carries the name, and refuses an unknown rig or a bare id", () => {
    expect(admitQueueDestination("dev@known-rig", ports(["known-rig"], null))).toBe(true);
    expect(admitQueueDestination("dev@nosuchrig", ports(["known-rig"], null))).toBe(false);
    expect(admitQueueDestination("dev", ports(["known-rig"], null))).toBe(false);
  });

  it("splits at the first @, so member@rig@x looks up rig 'rig@x'", () => {
    expect(admitQueueDestination("member@rig@x", ports(["rig"], null))).toBe(false);
    expect(admitQueueDestination("member@rig@x", ports(["rig@x"], null))).toBe(true);
  });

  it("always admits a human seat, with no rig", () => {
    expect(admitQueueDestination("human-operator@kernel", ports([], null))).toBe(true);
  });

  it("admits <local>@external only for a registered human", () => {
    expect(admitQueueDestination("mike@external", ports([], [{ entityId: "mike", address: "mike@external" }]))).toBe(true);
    expect(admitQueueDestination("stranger@external", ports([], [{ entityId: "mike", address: "mike@external" }]))).toBe(false);
    expect(admitQueueDestination("stranger@external", ports([], null))).toBe(false);
  });
});
