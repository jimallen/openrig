import { testContextUsageStore } from "./helpers/context-usage-store.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import type { ContextUsageStore } from "../src/domain/context-usage-store.js";

import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { must } from "./helpers/must.js";

describe("Context Usage Projection", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;
  let store: ContextUsageStore;

  beforeEach(() => {
    db = createFullTestDb();
    setup = createTestApp(db);
    store = testContextUsageStore(db, { host: fixedHostEnvironment(), stateDir: "/tmp/openrig-test" });
  });

  afterEach(() => { db.close(); });

  const KNOWN_USAGE = {
    availability: "known" as const,
    reason: null,
    source: "claude_statusline_json" as const,
    usedPercentage: 67,
    remainingPercentage: 33,
    contextWindowSize: 200000,
    totalInputTokens: 120000,
    totalOutputTokens: 14000,
    currentUsage: "67% used",
    transcriptPath: "/tmp/test.log",
    sessionId: "sess-123",
    sessionName: "dev-impl@test-rig",
    sampledAt: new Date().toISOString(),
    fresh: true,
  };

  // T1: NodeInventoryEntry includes contextUsage for Claude node with persisted data
  it("getNodeInventoryWithContext includes known contextUsage", () => {
    const rig = setup.rigRepo.createRig("test-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
    store.persist(node.id, KNOWN_USAGE);

    const inventory = inventoryOver(db).ofRigWithContext(rig.id, store);
    const entry = inventory.find((e) => e.logicalId === "dev.impl");

    expect(entry?.contextUsage).toBeDefined();
    expect(entry?.contextUsage?.availability).toBe("known");
    expect(entry?.contextUsage?.usedPercentage).toBe(67);
  });

  // T2: NodeInventoryEntry includes unknown contextUsage for non-Claude node
  it("getNodeInventoryWithContext returns unknown for non-Claude node", () => {
    const rig = setup.rigRepo.createRig("test-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.qa"), { runtime: "codex" });
    setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-qa@test-rig"));

    const inventory = inventoryOver(db).ofRigWithContext(rig.id, store);
    const entry = inventory.find((e) => e.logicalId === "dev.qa");

    expect(entry?.contextUsage?.availability).toBe("unknown");
  });

  // T3: NodeDetailEntry includes full contextUsage
  it("getNodeDetailWithContext includes full contextUsage", () => {
    const rig = setup.rigRepo.createRig("test-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
    store.persist(node.id, KNOWN_USAGE);

    const detail = inventoryOver(db).detailWithContext(rig.id, mintLogicalId("dev.impl"), store);
    expect(detail?.contextUsage?.availability).toBe("known");
    expect(detail?.contextUsage?.usedPercentage).toBe(67);
    expect(detail?.contextUsage?.contextWindowSize).toBe(200000);
  });

  // T4: Graph projection overlay includes compact context data
  it("graph overlay includes compact context data from inventory", async () => {
    const rig = setup.rigRepo.createRig("test-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
    store.persist(node.id, KNOWN_USAGE);

    // Test via HTTP route which uses context-aware inventory
    const res = await setup.app.request(`/api/rigs/${rig.id}/graph`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      nodes: {
        data?: {
          logicalId?: string;
          contextAvailability?: string;
          contextUsedPercentage?: number;
          contextTotalInputTokens?: number;
          contextTotalOutputTokens?: number;
        };
      }[];
    };
    const graphNode = body.nodes.find((n) => n.data?.logicalId === "dev.impl");
    expect(graphNode?.data?.contextAvailability).toBe("known");
    expect(graphNode?.data?.contextUsedPercentage).toBe(67);
    expect(graphNode?.data?.contextTotalInputTokens).toBe(120000);
    expect(graphNode?.data?.contextTotalOutputTokens).toBe(14000);
  });

  // T5: WhoamiResult includes contextUsage (via route)
  it("whoami includes contextUsage for Claude node", async () => {
    const rig = setup.rigRepo.createRig("test-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
    store.persist(node.id, KNOWN_USAGE);

    const res = await setup.app.request(`/api/whoami?nodeId=${node.id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { contextUsage?: { availability: string; usedPercentage: number } };
    expect(body.contextUsage).toBeDefined();
    expect(must(body.contextUsage).availability).toBe("known");
    expect(must(body.contextUsage).usedPercentage).toBe(67);
  });

  // T6: Unsupported runtime returns unknown honestly
  it("whoami returns unknown contextUsage for codex node", async () => {
    const rig = setup.rigRepo.createRig("test-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.qa"), { runtime: "codex" });
    setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-qa@test-rig"));

    const res = await setup.app.request(`/api/whoami?nodeId=${node.id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { contextUsage?: { availability: string } };
    expect(body.contextUsage).toBeDefined();
    expect(must(body.contextUsage).availability).toBe("unknown");
  });

  // T7: Node detail route returns context data
  it("node detail route includes contextUsage", async () => {
    const rig = setup.rigRepo.createRig("test-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
    store.persist(node.id, KNOWN_USAGE);

    const res = await setup.app.request(`/api/rigs/${rig.id}/nodes/${encodeURIComponent("dev.impl")}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { contextUsage?: { availability: string } };
    expect(body.contextUsage).toBeDefined();
    expect(must(body.contextUsage).availability).toBe("known");
  });
});
