// workspaces-n31: the daemon gives `rig doctor`'s host check the configured skill catalog root (skills.root, here through
// OPENRIG_SKILLS_ROOT), so its skill_catalog_root row judges the root a skill loadout would read. The battery found this wiring
// unpinned: a startup without it drops the row silently. A real daemon (createDaemon), its real doctor route, and a real fixture
// folder under the temp root, which every user can write, so the row must fail and name the root.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDaemon } from "../src/startup.js";

const made: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("the daemon's doctor host check judges the configured skill catalog root (workspaces-n31)", () => {
  it("a skills root set outside the OpenRig home, under the temp root, is reported unprotected and named", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-n31-doctor-")));
    made.push(root);
    const catalog = path.join(root, "skills");
    fs.mkdirSync(catalog);
    vi.stubEnv("OPENRIG_SKILLS_ROOT", catalog);
    const { app, db } = await createDaemon({ tmuxExec: () => Promise.resolve("") });
    try {
      const res = await app.request("/api/doctor/host", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ seatShell: false }) });
      expect(res.status).toBe(200);
      const { rows } = (await res.json()) as { rows: Array<{ name: string; status: string; reason?: string }> };
      const row = rows.find((r) => r.name === "skill_catalog_root");
      expect(row, JSON.stringify(rows.map((r) => r.name))).toBeDefined();
      expect(row).toMatchObject({ status: "fail" });
      expect(row!.reason).toContain(`the managed skill catalog root ${catalog} is not protected`);
    } finally {
      db.close();
    }
  });
});
