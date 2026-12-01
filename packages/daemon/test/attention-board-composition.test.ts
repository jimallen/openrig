import { expect, it, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

it("registers the attention board on the composed app", async () => {
  const db = createFullTestDb();
  try {
    const setup = createTestApp(db);
    const workflows = vi.spyOn(setup.attentionBoard, "recentBoundWorkflowIds");
    const response = await setup.app.request("/api/attention");
    expect(response.status).toBe(200);
    expect(workflows).toHaveBeenCalledOnce();
  } finally { db.close(); }
});
