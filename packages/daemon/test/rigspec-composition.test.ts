import { describe, expect, it, vi } from "vitest";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRigSpecExporter, composeRigSpecPreflight } from "../src/adapters/sqlite-rigspec-composition.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createFullTestDb, mockTmuxAdapter } from "./helpers/test-app.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeRuntimeProbeExec } from "../src/adapters/node-runtime-probe-failure.js";

describe("rig spec composition keeps the repository instance paired with its connection", () => {
  it("exports through the paired repository, even when another instance shares its database", () => {
    const db = createFullTestDb();
    const other = createFullTestDb();
    try {
      const rig = composeRigRepository(db);
      const sameDbOtherRepository = composeRigRepository(db);
      const created = rig.repository.createRig("paired-export");
      const reads = vi.spyOn(rig.repository, "getRig");
      const otherReads = vi.spyOn(sameDbOtherRepository.repository, "getRig");
      const records = new SqliteSessionRecords(db);
      const composed = composeRigSpecExporter(rig, { sessionRegistry: new SessionRegistry(records), sessionRecords: records });
      expect(composed.sharesConnectionWith(db)).toBe(true);
      expect(composed.sharesConnectionWith(other)).toBe(false);
      composed.service.exportRig(created.id);
      expect(reads).toHaveBeenCalledWith(created.id);
      expect(otherReads).not.toHaveBeenCalled();
    } finally { other.close(); db.close(); }
  });

  it("preflights through the paired repository, even when another instance shares its database", async () => {
    const db = createFullTestDb();
    const other = createFullTestDb();
    try {
      const rig = composeRigRepository(db);
      const sameDbOtherRepository = composeRigRepository(db);
      const reads = vi.spyOn(rig.repository, "listRigs");
      const otherReads = vi.spyOn(sameDbOtherRepository.repository, "listRigs");
      const composed = composeRigSpecPreflight(rig, { tmuxAdapter: mockTmuxAdapter(), host: fixedHostEnvironment(), cwdFs: nodeCwdFs, probeExec: nodeRuntimeProbeExec(() => Promise.resolve("")) });
      expect(composed.sharesConnectionWith(db)).toBe(true);
      expect(composed.sharesConnectionWith(other)).toBe(false);
      await composed.service.check({ schemaVersion: 1, name: "paired-preflight", version: "1", nodes: [], edges: [] });
      expect(reads).toHaveBeenCalledOnce();
      expect(otherReads).not.toHaveBeenCalled();
    } finally { other.close(); db.close(); }
  });
});
