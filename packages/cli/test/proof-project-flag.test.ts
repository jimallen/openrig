// #132 — rig proof show/judge carry a catalog project to the daemon (--project or a <project>: prefix).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { must } from "./helpers/must.js";

const calls: { method: string; url: string; body?: Record<string, unknown> }[] = [];
let readExtra: Record<string, unknown> = {};
let refused: "get" | "post" | null = null;
vi.mock("../src/client.js", () => ({
  DaemonClient: class {
    get(url: string) {
      calls.push({ method: "GET", url });
      if (refused === "get") return Promise.resolve({ status: 403, data: { error: "outside_tailnet", what_to_do: "Connect the violet observatory." } });
      return Promise.resolve({ status: 200, data: { items: [{ id: "i1", text: "Prove it.", index: 1, revision: "r1", judgment: null }], ...readExtra } });
    }
    post(url: string, body: Record<string, unknown>) {
      calls.push({ method: "POST", url, body });
      if (refused === "post") return Promise.resolve({ status: 403, data: { error: "outside_tailnet", what_to_do: "Connect the violet observatory." } });
      return Promise.resolve({ status: 201, data: { ok: true } });
    }
  },
}));
const { proofCommand } = await import("../src/commands/proof.js");

const run = (args: string[]) => proofCommand().parseAsync(["node", "proof", ...args]);
beforeEach(() => { calls.length = 0; readExtra = {}; refused = null; vi.spyOn(console, "log").mockImplementation(() => { /* noop */ }); });
afterEach(() => { process.exitCode = undefined; vi.restoreAllMocks(); });

describe("rig proof --project (#132)", () => {
  it.each(["show", "judge-read", "judge-post"].flatMap((site) => [false, true].map((json) => [site, json] as const)))("%s preserves refusal guidance (json=%s)", async (site, json) => {
    refused = site === "judge-post" ? "post" : "get";
    const log = vi.mocked(console.log), error = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    const args = site === "show" ? ["show", "m"] : ["judge", "m#i1", "--verdict", "accept", "--reason", "seen"];
    await run([...args, ...(json ? ["--json"] : [])]);
    expect(calls.at(-1)?.method).toBe(site === "judge-post" ? "POST" : "GET");
    expect(process.exitCode).toBe(1);
    if (json) {
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ ok: false, error: "outside_tailnet", what_to_do: "Connect the violet observatory." });
    }
    expect(error.mock.calls.flat().join("\n")).toContain("what to do: Connect the violet observatory.");
  });
  it("show passes --project and the scope as query parameters", async () => {
    await run(["show", "m0/slices/01-t001", "--project", "alpha"]);
    expect(must(calls[0], "calls[0]").url).toBe("/api/proof?project=alpha&scope=m0%2Fslices%2F01-t001");
  });
  it("show without a scope reads that project's readiness; without --project the request is unchanged", async () => {
    await run(["show", "--project", "beta"]);
    await run(["show", "m0/slices/01-t001"]);
    await run(["show"]);
    expect(calls.map(c => c.url)).toEqual(["/api/proof?project=beta", "/api/proof?scope=m0%2Fslices%2F01-t001", "/api/proof"]);
  });
  it("judge forwards --project on the preparation read and the judgment body", async () => {
    await run(["judge", "m0/slices/01-t001#i1", "--project", "alpha", "--verdict", "accept", "--reason", "seen", "--evidence", "proof/e.md"]);
    expect(must(calls[0], "calls[0]").url).toBe("/api/proof?project=alpha&scope=m0%2Fslices%2F01-t001&evidence=proof%2Fe.md");
    expect(must(calls[1], "calls[1]").body).toMatchObject({ scope: "m0/slices/01-t001", item: "i1", project: "alpha" });
  });
  it("judge passes a <project>: prefixed scope through verbatim and adds no project field", async () => {
    await run(["judge", "alpha:m0/slices/01-t001#i1", "--verdict", "reject", "--reason", "no"]);
    expect(must(calls[0], "calls[0]").url).toBe("/api/proof?scope=alpha%3Am0%2Fslices%2F01-t001");
    expect(must(calls[1], "calls[1]").body).toMatchObject({ scope: "alpha:m0/slices/01-t001" });
    expect(must(calls[1], "calls[1]").body).not.toHaveProperty("project");
  });
  it("judge pins the project root its prepared read returned (projectRoot), and sends none for a workspace read", async () => {
    readExtra = { project: { id: "alpha", root: "/work/alpha" } };
    await run(["judge", "alpha:m0/slices/01-t001#i1", "--verdict", "accept", "--reason", "seen"]);
    expect(must(calls[1], "calls[1]").body).toMatchObject({ scope: "alpha:m0/slices/01-t001", projectRoot: "/work/alpha" });
    readExtra = {};
    await run(["judge", "m0/slices/01-t001#i1", "--verdict", "accept", "--reason", "seen"]);
    expect(must(calls[3], "calls[3]").body).not.toHaveProperty("projectRoot");
  });
});
