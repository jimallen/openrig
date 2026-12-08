// workspaces-annq: /healthz serves the daemon's LIVE bind plan, so a tailnet listener opened after boot shows in `bind.hosts` and
// `bind.tailnet`; the boot plan is only the fallback when no live reader is wired.
import { describe, it, expect } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import type { BindPlan } from "../src/domain/network/bind-plan.js";

const BOOT: BindPlan = { mode: "default", hosts: ["127.0.0.1"], tailscaleDetected: false, tailnet: "waiting" };
const LATE: BindPlan = { mode: "default", hosts: ["127.0.0.1", "100.64.7.8"], tailscaleDetected: true, tailnet: "bound" };

async function bindOf(opts: { bindPlan?: BindPlan; bindStatus?: () => BindPlan }): Promise<unknown> {
  const db = createFullTestDb();
  try {
    const { app } = createTestApp(db, opts);
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    return ((await res.json()) as { bind?: unknown }).bind;
  } finally {
    db.close();
  }
}

describe("workspaces-annq: /healthz serves the live bind plan", () => {
  it("reads the live plan at request time, over the boot plan", async () => {
    let live = BOOT;
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db, { bindPlan: BOOT, bindStatus: () => live });
      expect(((await (await app.request("/healthz")).json()) as { bind: unknown }).bind).toEqual(BOOT);
      live = LATE;
      expect(((await (await app.request("/healthz")).json()) as { bind: unknown }).bind).toEqual(LATE);
    } finally {
      db.close();
    }
  });

  it("falls back to the boot plan when no live reader is wired, and has no bind block with neither", async () => {
    expect(await bindOf({ bindPlan: BOOT })).toEqual(BOOT);
    expect(await bindOf({})).toBeUndefined();
  });
});
