import { describe, expect, it, vi } from "vitest";
import { selectProofTarget } from "../src/domain/proof/ports.js";

function fixture() {
  const owner = { slicesRoot: "/workspace/missions" };
  const projects = {
    alpha: { id: "alpha", root: "/alpha", missionsRoot: "/alpha/missions" },
    beta: { id: "beta", root: "/beta", missionsRoot: "/beta/missions" },
  };
  const facts = {
    catalogued: vi.fn((id: string) => id === "alpha" ? projects.alpha : id === "beta" ? projects.beta : null),
    project: vi.fn((id: string) => {
      if (id === "alpha") return projects.alpha;
      if (id === "beta") return projects.beta;
      throw new Error("catalog failure");
    }),
    workspaceRoot: vi.fn(() => owner.slicesRoot),
    workspaceOwner: vi.fn(() => owner),
    scopeExists: vi.fn((_root: string | null, _scope: string) => false),
  };
  return { owner, projects, facts };
}
const select = <Owner extends { slicesRoot: string }>(facts: Parameters<typeof selectProofTarget<Owner>>[1], rawScope: string | undefined, project: unknown = undefined, expectedRoot: unknown = undefined) =>
  selectProofTarget({ rawScope, project, expectedRoot }, facts);

describe("proof target selection", () => {
  it("keeps a literal colon path and avoids probing its prefix when the literal exists", () => {
    const { owner, facts } = fixture();
    facts.scopeExists.mockReturnValue(true);
    expect(select(facts, "alpha:m0")).toEqual({ root: "/workspace/missions", evidenceRoot: "/workspace", scope: "alpha:m0", owner, project: null });
    expect(facts.scopeExists).toHaveBeenCalledWith("/workspace/missions", "alpha:m0");
    expect(facts.catalogued).not.toHaveBeenCalled();
    expect(facts.project).not.toHaveBeenCalled();
  });
  it("selects a known prefix, but treats an unknown prefix as a literal workspace path", () => {
    const { owner, facts } = fixture();
    expect(select(facts, "alpha:m0")).toEqual({ root: "/alpha/missions", evidenceRoot: "/alpha", scope: "m0", owner: null, project: { id: "alpha", root: "/alpha" } });
    expect(select(facts, "unknown:m0")).toEqual({ root: "/workspace/missions", evidenceRoot: "/workspace", scope: "unknown:m0", owner, project: null });
  });
  it("checks a literal in the flagged project before considering a prefix conflict", () => {
    const { facts } = fixture();
    facts.scopeExists.mockReturnValue(true);
    expect(select(facts, "alpha:m0", "beta")).toEqual({ root: "/beta/missions", evidenceRoot: "/beta", scope: "alpha:m0", owner: null, project: { id: "beta", root: "/beta" } });
    expect(facts.scopeExists).toHaveBeenCalledWith("/beta/missions", "alpha:m0");
    expect(facts.catalogued.mock.calls).toEqual([["beta"]]);
  });
  it("does not interpret a Windows absolute path as a project prefix", () => {
    const { owner, facts } = fixture();
    for (const scope of ["C:\\work\\m0", "C:/work/m0"]) {
      expect(select(facts, scope)).toEqual({ root: "/workspace/missions", evidenceRoot: "/workspace", scope, owner, project: null });
    }
    expect(facts.catalogued).not.toHaveBeenCalled();
    expect(facts.scopeExists).not.toHaveBeenCalled();
  });
  it("refuses invalid inputs before reads, then conflict before project lookup, then a changed root", () => {
    const { facts } = fixture();
    expect(() => select(facts, "alpha:m0", 1, 2)).toThrow("Project must be a catalog project id");
    expect(() => select(facts, "alpha:m0", "beta", 2)).toThrow("projectRoot must be the root a prepared read returned");
    expect(facts.catalogued).not.toHaveBeenCalled();
    expect(() => select(facts, "alpha:m0", "beta")).toThrow("Scope names project alpha but --project names beta; select one project");
    expect(facts.project).not.toHaveBeenCalled();
    expect(() => select(facts, "alpha:m0", undefined, "/old")).toThrow("Project alpha now resolves to /alpha, not the /old the prepared read used; read the proof again");
  });
  it("propagates unexpected catalog failures", () => {
    const { facts } = fixture();
    facts.catalogued.mockImplementation(() => { throw new Error("catalog unavailable"); });
    expect(() => select(facts, "alpha:m0")).toThrow("catalog unavailable");
  });
});
