// workspaces-n31: the daemon gives `rig doctor`'s host check the configured skill catalog root (skills.root, here through
// OPENRIG_SKILLS_ROOT), so its skill_catalog_root row judges the root a skill loadout would read. The battery found this wiring
// unpinned: a startup without it drops the row silently. A real daemon (createDaemon), its real doctor route, and a real fixture
// folder with an explicitly group-writable ancestor, so the row must fail and name that ancestor.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OPENRIG_HOME } from "../src/openrig-compat.js";
import { createDaemon } from "../src/startup.js";

import { censusTimeout } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";
// workspaces-8or4: this census costs 8.7 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(8_700) });

const made: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("the daemon's doctor host check judges the configured skill catalog root (workspaces-n31)", () => {
  it("a skills root set outside the OpenRig home, under the temp root, is reported unprotected and named", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-n31-doctor-")));
    made.push(root);
    // Do not assume TMPDIR has a writable ancestor: make this fixture's own ancestor unprotected.
    fs.chmodSync(root, 0o770);
    const catalog = path.join(root, "skills");
    fs.mkdirSync(catalog);
    vi.stubEnv("OPENRIG_SKILLS_ROOT", catalog);
    const { app, db } = await createDaemon({ tmuxExec: () => Promise.resolve("") });
    try {
      const res = await app.request("/api/doctor/host", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ seatShell: false }) });
      expect(res.status).toBe(200);
      const { rows } = (await res.json()) as { rows: { name: string; status: string; reason?: string }[] };
      const row = rows.find((r) => r.name === "skill_catalog_root");
      expect(row, JSON.stringify(rows.map((r) => r.name))).toBeDefined();
      expect(row).toMatchObject({ status: "fail" });
      expect(must(row).reason).toContain(`the managed skill catalog root ${catalog} is not protected: ${root} is writable by group or others`);
    } finally {
      db.close();
    }
  });

  it("CoS ruling (A): the default root inside the OpenRig home is not judged, and the row says why (the daemon passes its home)", async () => {
    // The hermetic OpenRig home lies under the temp root, so judged it would fail; the daemon's own home exempts it.
    const skills = path.join(OPENRIG_HOME, "skills");
    const madeHere = !fs.existsSync(skills);
    if (madeHere) fs.mkdirSync(skills);
    const { app, db } = await createDaemon({ tmuxExec: () => Promise.resolve("") });
    try {
      const res = await app.request("/api/doctor/host", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ seatShell: false }) });
      const { rows } = (await res.json()) as { rows: { name: string; status: string; message: string }[] };
      expect(rows.find((r) => r.name === "skill_catalog_root")).toMatchObject({
        status: "pass", message: `The managed skill catalog root ${skills} is inside the OpenRig home, which OpenRig keeps private to you at every daemon start.`,
      });
    } finally {
      db.close();
      if (madeHere) fs.rmdirSync(skills); // only the empty folder this row made
    }
  });
});
