// workspaces-tfl: the twin's fetch stub answers the endpoints behind the surfaces the accessibility scan could not reach
// before, with the fixtures of twin/fixtures-coverage.ts, as each real hook asks for them; anything else still falls through
// to the benign 404. Importing the stub installs it as globalThis.fetch for this file.
import { describe, it, expect, beforeAll } from "vitest";
import {
  PLUGIN_ID, SKILL_ID, WORKFLOW_INSTANCE_ID, libraryReviewById, librarySkills, pluginDetailById, proofDetailByName, workflowTraceById,
} from "../twin/fixtures-coverage.js";
import { specLibrary } from "../twin/fixtures.js";

beforeAll(async () => { await import("../twin/fetch-stub.js"); });

const get = async (url: string) => {
  const res = await fetch(url);
  return { status: res.status, body: (await res.json()) as unknown };
};
const enc = encodeURIComponent;

describe("twin fetch stub: the spec library as useSpecLibrary asks for it", () => {
  it("lists every entry, or the entries of one kind", async () => {
    expect(await get("/api/specs/library")).toEqual({ status: 200, body: specLibrary });
    const rigs = await get("/api/specs/library?kind=rig");
    expect(rigs.body).toEqual(specLibrary.filter((e) => e.kind === "rig"));
    expect((rigs.body as unknown[]).length).toBe(1);
  });

  it("answers a review by the entry id, decoded, and 404s an unknown one", async () => {
    expect(await get(`/api/specs/library/spec_build_rig/review`)).toEqual({ status: 200, body: libraryReviewById["spec_build_rig"] });
    expect(await get(`/api/specs/library/${enc("workflow:review-changes:1.0.0")}/review`))
      .toEqual({ status: 200, body: libraryReviewById["workflow:review-changes:1.0.0"] });
    expect((await get(`/api/specs/library/spec_nope/review`)).status).toBe(404);
  });

  it("the rig review has a pod with members, the rows that open the sub-spec drawer", () => {
    const review = libraryReviewById["spec_build_rig"] as { pods?: { members: unknown[] }[] };
    expect(review.pods?.[0]?.members.length).toBeGreaterThanOrEqual(2);
  });
});

describe("twin fetch stub: the skill library and a skill's files", () => {
  it("lists the skills, and lists and reads the skill's files by relative path", async () => {
    expect(await get("/api/skills/library")).toEqual({ status: 200, body: librarySkills });
    const root = await get(`/api/skills/${enc(SKILL_ID)}/files/list?path=`);
    expect((root.body as { entries: { name: string }[] }).entries.map((e) => e.name)).toEqual(["SKILL.md", "examples"]);
    const nested = await get(`/api/skills/${enc(SKILL_ID)}/files/read?path=${enc("examples/walkthrough.md")}`);
    expect((nested.body as { content: string }).content).toContain("# Walkthrough");
  });

  it("an unknown skill or file falls through to the 404", async () => {
    expect((await get(`/api/skills/${enc("workspace:x:other")}/files/list?path=`)).status).toBe(404);
    expect((await get(`/api/skills/${enc(SKILL_ID)}/files/read?path=missing.md`)).status).toBe(404);
  });
});

describe("twin fetch stub: a plugin's detail, users and files", () => {
  it("answers the detail, the used-by list, a listing and a read", async () => {
    expect(await get(`/api/plugins/${enc(PLUGIN_ID)}`)).toEqual({ status: 200, body: pluginDetailById[PLUGIN_ID] });
    expect(((await get(`/api/plugins/${enc(PLUGIN_ID)}/used-by`)).body as unknown[]).length).toBe(1);
    const list = await get(`/api/plugins/${enc(PLUGIN_ID)}/files/list?path=hooks`);
    expect((list.body as { entries: { name: string }[] }).entries.map((e) => e.name)).toEqual(["hooks.json"]);
    expect(((await get(`/api/plugins/${enc(PLUGIN_ID)}/files/read?path=README.md`)).body as { content: string }).content).toContain("# openrig-core");
  });

  it("an unknown plugin falls through to the 404 on every path", async () => {
    for (const tail of ["", "/used-by", "/files/list?path=", "/files/read?path=README.md"]) {
      expect((await get(`/api/plugins/${enc("vendored:nope")}${tail}`)).status, tail).toBe(404);
    }
  });
});

describe("twin fetch stub: a workflow instance and a slice with proof", () => {
  it("answers the instance's trace, and 404s an unknown instance", async () => {
    expect(await get(`/api/workflow/${WORKFLOW_INSTANCE_ID}/trace`)).toEqual({ status: 200, body: workflowTraceById[WORKFLOW_INSTANCE_ID] });
    expect((await get(`/api/workflow/wf_nope/trace`)).status).toBe(404);
  });

  it("the trace names a workflow the library reviews, so the page draws its graph", () => {
    const trace = workflowTraceById[WORKFLOW_INSTANCE_ID];
    if (!trace) throw new Error(`Expected workflow trace fixture for ${WORKFLOW_INSTANCE_ID}`);
    const { workflowName, workflowVersion } = trace.instance;
    expect(libraryReviewById[`workflow:${workflowName}:${workflowVersion}`]).toBeDefined();
  });

  it("serves the proof slice's detail, with a screenshot in its packet", async () => {
    const detail = await get("/api/slices/EX.1.0.0.01");
    const expected = proofDetailByName["EX.1.0.0.01"];
    if (!expected) throw new Error('Expected proofDetailByName["EX.1.0.0.01"]');
    expect(detail).toEqual({ status: 200, body: expected });
    expect(expected.tests.proofPackets[0]?.screenshots.length).toBe(1);
  });

  it("lists the corrective slice's proof/ folder", async () => {
    const list = await get(`/api/files/list?root=workspace&path=${enc("missions/release-2.0.0/slices/07-review-stack/proof")}`);
    expect((list.body as { entries: { name: string }[] }).entries.map((e) => e.name)).toEqual(["stack-390-delivered.png", "drawer-right.png"]);
  });
});
