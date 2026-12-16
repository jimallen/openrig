import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { pack } from "./helpers/bundle-io.js";
import { createHash } from "node:crypto";

async function bundleAt(dir: string): Promise<string> {
  const staging = path.join(dir, "staging");
  fs.mkdirSync(staging);
  const rig = "version: '0.2'\nname: test\npods: []\nedges: []\n";
  fs.writeFileSync(path.join(staging, "rig.yaml"), rig);
  const digest = createHash("sha256").update(rig).digest("hex");
  fs.writeFileSync(path.join(staging, "bundle.yaml"), `schema_version: 2\nname: test\nversion: '1.0'\ncreated_at: '2026-01-01T00:00:00Z'\nrig_spec: rig.yaml\nagents: []\nintegrity:\n  algorithm: sha256\n  files:\n    rig.yaml: '${digest}'\n`);
  const sourceRef = path.join(dir, "team.rigbundle");
  await pack(staging, sourceRef);
  return sourceRef;
}

describe("prebuilt bundle configuration", () => {
  it.each(["plan", "apply"] as const)("refuses an override in %s before unpacking the bundle", async (mode) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-configuration-"));
    const ctx = createTestApp(createFullTestDb());
    try {
      const sourceRef = await bundleAt(dir);
      const unpack = vi.spyOn(ctx.bundleIo.archive, "unpack");
      const result = await ctx.bootstrapOrchestrator.bootstrap({
        mode, sourceRef, sourceKind: "rig_bundle", configuration: { preset: "custom" },
      });
      expect(result.status).toBe("failed");
      expect(result.stages[0]?.detail).toMatchObject({ code: "configuration_not_applicable" });
      expect(unpack).not.toHaveBeenCalled();
    } finally {
      ctx.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([{}, { seats: [] }])("does not treat empty choices as overrides", async (configuration) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-configuration-"));
    const ctx = createTestApp(createFullTestDb());
    try {
      const sourceRef = await bundleAt(dir);
      const unpack = vi.spyOn(ctx.bundleIo.archive, "unpack");
      const result = await ctx.bootstrapOrchestrator.bootstrap({ mode: "plan", sourceRef, sourceKind: "rig_bundle", configuration });
      expect(result.stages[0]?.detail).toMatchObject({ source: "pod_bundle" });
      expect(unpack).toHaveBeenCalled();
    } finally {
      ctx.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

});
