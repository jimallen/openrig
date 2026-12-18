// @gate-subprocess-targets: packages/daemon/test/helpers/lifecycle-ops-daemon.ts
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HC, PrivateCore } from "./hc-private-core.js";
import { runLifecycleOp } from "./helpers/lifecycle-ops-run.js";
import { must } from "./helpers/must.js";

describe.skipIf(!HC)("dw2z private fresh and handover persona", () => {
  const core = new PrivateCore("dw2z");
  const startPrivate = (instance: PrivateCore) => {
    expect(instance.socketPath.startsWith(`${instance.root}/`)).toBe(true);
    expect(instance.env["HOME"]?.startsWith(`${instance.root}/`)).toBe(true);
    instance.start();
  };
  beforeAll(() => { startPrivate(core); });
  afterAll(() => { core.stop(); });
  it("reports the delivered persona after fresh launch and fresh-source handover", async () => {
    const r = await runLifecycleOp(core, "persona", { LOD_POLLS: "0" });
    expect(r.events.filter(e => e.kind === "child-error")).toEqual([]);
    const fresh = must(r.events.find(e => e.kind === "persona-fresh"));
    const handover = must(r.events.find(e => e.kind === "persona-handover"));
    expect(fresh, JSON.stringify(fresh)).toMatchObject({ fresh: { status: 200 }, nodes: [{ personaRelease: { state: "current" } }] });
    expect(handover, JSON.stringify(handover)).toMatchObject({ handover: { status: 200 }, nodes: [{ personaRelease: { state: "current" } }], provenanceRows: { n: 2 } });
    expect(r.events.filter(e => e.kind === "persona-role-delivered")).toHaveLength(2);
    const afterFresh = r.events.slice(r.events.indexOf(fresh) + 1);
    const launch = afterFresh.findIndex(e => e.kind === "persona-harness-launch");
    const ready = afterFresh.findIndex(e => e.kind === "persona-harness-ready");
    const role = afterFresh.findIndex(e => e.kind === "persona-role-delivered");
    const restore = afterFresh.findIndex(e => e.kind === "persona-packet-observation" && typeof e["id"] === "string" && e["id"].endsWith("-restore"));
    expect(launch).toBeGreaterThanOrEqual(0);
    expect(ready).toBeGreaterThan(launch);
    expect(role).toBeGreaterThan(ready);
    expect(restore).toBeGreaterThan(role);
  }, 120_000);
  it.each(["missing", "unmapped", "unmarked"]) ("leaves %s role evidence unknown", async (mode) => {
    const isolated = new PrivateCore(`dw2z-${mode}`);
    try {
      startPrivate(isolated);
      const r = await runLifecycleOp(isolated, "persona", { LOD_POLLS: "0", DW2Z_MODE: mode });
      expect(r.events.filter(e => e.kind === "child-error")).toEqual([]);
      expect(r.events.find(e => e.kind === "persona-fresh")).toMatchObject({ fresh: { status: 200 }, nodes: [{ personaRelease: { state: "current" } }] });
      expect(r.events.find(e => e.kind === "persona-handover")).toMatchObject({ handover: { status: 200 }, nodes: [{ personaRelease: { state: "unknown" } }], provenanceRows: { n: 1 } });
      if (mode === "unmarked") {
        const after = r.events.slice(r.events.findIndex(e => e.kind === "persona-fresh") + 1);
        expect(after.filter(e => e.kind === "persona-startup-delivered").map(e => e["path"])).toEqual(["role.md"]);
      }
    } finally { isolated.stop(); }
  }, 120_000);

  it("delivers a filesystem role before launching the successor", async () => {
    const isolated = new PrivateCore("dw2z-pre");
    try {
      startPrivate(isolated);
      const r = await runLifecycleOp(isolated, "persona", { LOD_POLLS: "0", DW2Z_MODE: "pre" });
      expect(r.events.filter(e => e.kind === "child-error")).toEqual([]);
      expect(r.events.find(e => e.kind === "persona-handover")).toMatchObject({ handover: { status: 200 }, nodes: [{ personaRelease: { state: "current" } }], provenanceRows: { n: 2 } });
      const after = r.events.slice(r.events.findIndex(e => e.kind === "persona-fresh") + 1);
      const role = after.findIndex(e => e.kind === "persona-role-delivered");
      const launch = after.findIndex(e => e.kind === "persona-harness-launch");
      expect(role).toBeGreaterThanOrEqual(0);
      expect(launch).toBeGreaterThan(role);
    } finally { isolated.stop(); }
  }, 120_000);

  it("delivers a role and another startup file under distinct ids", async () => {
    const isolated = new PrivateCore("dw2z-multi");
    try {
      startPrivate(isolated);
      const r = await runLifecycleOp(isolated, "persona", { LOD_POLLS: "0", DW2Z_MODE: "multi" });
      expect(r.events.filter(e => e.kind === "child-error")).toEqual([]);
      expect(r.events.find(e => e.kind === "persona-handover")).toMatchObject({ handover: { status: 200 }, nodes: [{ personaRelease: { state: "current" } }], provenanceRows: { n: 2 } });
      const start = r.events.findIndex(e => e.kind === "persona-fresh");
      const after = r.events.slice(start + 1);
      expect(after.filter(e => e.kind === "persona-startup-delivered").map(e => e["path"])).toEqual(["role.md", "extra.md"]);
      const ids = after.filter(e => e.kind === "persona-packet-observation" && typeof e["id"] === "string" && e["id"].includes("-startup-")).map(e => e["id"]);
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
    } finally { isolated.stop(); }
  }, 120_000);

  it("reuses the landed file id if delivery is retried in the same reservation", async () => {
    const isolated = new PrivateCore("dw2z-retry");
    try {
      startPrivate(isolated);
      const r = await runLifecycleOp(isolated, "persona", { LOD_POLLS: "0", DW2Z_MODE: "retry" });
      expect(r.events.filter(e => e.kind === "child-error")).toEqual([]);
      expect(r.events.find(e => e.kind === "persona-handover")).toMatchObject({ handover: { status: 200 }, nodes: [{ personaRelease: { state: "current" } }], provenanceRows: { n: 2 } });
      const after = r.events.slice(r.events.findIndex(e => e.kind === "persona-fresh") + 1);
      expect(after.filter(e => e.kind === "persona-packet-observation" && typeof e["id"] === "string" && e["id"].includes("-startup-"))).toHaveLength(1);
    } finally { isolated.stop(); }
  }, 120_000);

  it.each(["failed", "ambiguous", "duplicate"]) ("refuses %s successor delivery without recording a persona", async (mode) => {
    const isolated = new PrivateCore(`dw2z-${mode}`);
    try {
      startPrivate(isolated);
      const r = await runLifecycleOp(isolated, "persona", { LOD_POLLS: "0", DW2Z_MODE: mode });
      expect(r.events.filter(e => e.kind === "child-error")).toEqual([]);
      expect(r.events.find(e => e.kind === "persona-fresh")).toMatchObject({ fresh: { status: 200 }, nodes: [{ personaRelease: { state: "current" } }] });
      expect(r.events.find(e => e.kind === "persona-handover")).toMatchObject({ handover: { body: { ok: false } }, provenanceRows: { n: 1 } });
      const after = r.events.slice(r.events.findIndex(e => e.kind === "persona-fresh") + 1);
      if (mode === "failed") expect(after.some(e => e.kind === "persona-successor-delivery-attempt")).toBe(true);
      if (mode === "duplicate" || mode === "ambiguous") expect(after.filter(e => e.kind === "persona-startup-delivered")).toHaveLength(0);
    } finally { isolated.stop(); }
  }, 120_000);

});
