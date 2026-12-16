import { describe, expect, it, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

describe("bootstrap applicability refusal status", () => {
  it.each(["plan", "apply"] as const)("maps a configuration refusal to HTTP 400 in %s", async (mode) => {
    const ctx = createTestApp(createFullTestDb());
    try {
      vi.spyOn(ctx.bootstrapOrchestrator, "bootstrap").mockResolvedValue({
        runId: "test-run", status: "failed", errors: ["configuration refused"], warnings: [],
        stages: [{ stage: "resolve_spec", status: "failed", detail: { code: "configuration_not_applicable" } }],
      });
      const res = await ctx.app.request(`/api/bootstrap/${mode}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: "/team.rigbundle", sourceKind: "rig_bundle" }),
      });
      expect(res.status).toBe(400);
      const result = await res.json() as { stages: { detail: { code: string } }[] };
      expect(result.stages[0]?.detail.code).toBe("configuration_not_applicable");
    } finally {
      ctx.db.close();
    }
  });
});
