import { expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { RigSpecExporter } from "../src/domain/rigspec-exporter.js";
import { logicalId } from "../src/domain/logical-id.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";

it("exports the complete recorded legacy spec", () => {
  const db = createFullTestDb();
  try {
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const records = new SqliteSessionRecords(db);
    const registry = new SessionRegistry(db, records);
    const exporter = new RigSpecExporter({ rigRepo, sessionRegistry: registry, sessionRecords: records });
    const rig = rigRepo.createRig("parity");
    const first = rigRepo.addNode(rig.id, logicalId("first"), { runtime: "claude-code", role: "reviewer", model: "model", cwd: "/work" });
    const second = rigRepo.addNode(rig.id, logicalId("second"), { runtime: "codex" });
    rigRepo.addEdge(rig.id, first.id, second.id, "delegates_to");
    expect(exporter.exportRig(rig.id)).toEqual({
      schemaVersion: 1,
      name: "parity",
      version: "0.1.0",
      nodes: [
        { id: "first", runtime: "claude-code", role: "reviewer", model: "model", cwd: "/work" },
        { id: "second", runtime: "codex" },
      ],
      edges: [{ from: "first", to: "second", kind: "delegates_to" }],
    });
  } finally { db.close(); }
});
