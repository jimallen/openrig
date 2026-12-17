import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { inventoryCaptureOptions, ShadowCapture } from "../src/domain/shadow-capture.js";
import { openPrivateShadowWriter } from "../src/adapters/node-shadow-writer.js";
import { nodeId } from "../src/domain/node-id.js";
import { sessionName } from "../src/domain/session-name.js";
import type { NodeInventoryEntry } from "../src/domain/node-inventory-types.js";
import { logicalId } from "../src/domain/logical-id.js";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const seat = nodeId("seat");
const capture = () => new ShadowCapture({ destination: "/unused", maxRecords: 1, maxBytes: 1024, capacity: 1, maxQueuedBytes: 1024, maxObservationBytes: 1024 }, openPrivateShadowWriter);

it.each(["modern", "legacy"])("reads the unique %s binding and newest tenure before capture", (schema) => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE bindings (node_id TEXT, tmux_session TEXT, tmux_pane TEXT${schema === "modern" ? ", attachment_type TEXT, terminal_address TEXT" : ""});
      CREATE TABLE occupant_tenures (node_id TEXT, generation_ordinal INTEGER, generation_uuid TEXT);`);
    if (schema === "modern") db.prepare("INSERT INTO bindings VALUES (?, ?, ?, ?, ?)").run(seat, "seat@rig", "%1", "hc", "t7");
    else db.prepare("INSERT INTO bindings VALUES (?, ?, ?)").run(seat, "seat@rig", "%1");
    db.prepare("INSERT INTO occupant_tenures VALUES (?, ?, ?)").run(seat, 1, "old");
    db.prepare("INSERT INTO occupant_tenures VALUES (?, ?, ?)").run(seat, 2, "new");
    const records = new SqliteSessionRecords(db);
    const binding = must(inventoryCaptureOptions(records, capture()).observationBinding);
    const entry = { nodeId: seat, canonicalSessionName: sessionName("seat@rig") } as NodeInventoryEntry;
    expect(binding(entry)).toEqual({ nodeId: seat, pane: schema === "modern" ? "t7" : "%1", occupant: "new" });
    expect(binding({ ...entry, canonicalSessionName: sessionName("other@rig") })).toEqual({ nodeId: seat, pane: null, occupant: null });
    db.prepare(schema === "modern" ? "INSERT INTO bindings VALUES (?, ?, ?, ?, ?)" : "INSERT INTO bindings VALUES (?, ?, ?)")
      .run(...(schema === "modern" ? [seat, "seat@rig", "%2", "tmux", null] : [seat, "seat@rig", "%2"]));
    expect(binding(entry)).toEqual({ nodeId: seat, pane: null, occupant: null });
    db.exec("DROP TABLE occupant_tenures");
    expect(binding(entry)).toEqual({ nodeId: seat, pane: null, occupant: null });
  } finally { db.close(); }
});

it("does not ask the session port when capture is disabled", () => {
  let reads = 0;
  const options = inventoryCaptureOptions({ captureBindingOf: () => { reads++; return null; } });
  expect(options).toEqual({});
  expect(reads).toBe(0);
});

it.each(["nodes?full=true", "nodes/worker", "graph?full=true"])("routes %s read capture labels from session records", async (path) => {
  const db = createFullTestDb();
  try {
    const tmux = mockTmuxAdapter();
    const setup = createTestApp(db, { tmux, appDeps: { shadowCapture: capture() } });
    const rig = setup.rigRepo.createRig("capture-rig");
    const node = setup.rigRepo.addNode(rig.id, logicalId("worker"), { runtime: "stub" });
    const name = sessionName("worker@capture-rig");
    seedSeatBinding(setup.sessionRegistry, node.id, { tmuxSession: name, tmuxPane: "%1" });
    const session = setup.sessionRegistry.registerSession(node.id, name);
    forceSessionStatus(setup.sessionRegistry, session.id, "running");
    const read = vi.spyOn(setup.sessionRecords, "captureBindingOf");
    const response = await setup.app.request(`/api/rigs/${rig.id}/${path}`);
    expect(response.status).toBe(200);
    expect(read).toHaveBeenCalledWith(node.id, name);
  } finally { db.close(); }
});

it("refuses inventory capture when session records use another database", async () => {
  const db = createFullTestDb();
  const other = createFullTestDb();
  try {
    const tmux = mockTmuxAdapter();
    const setup = createTestApp(db, { tmux, appDeps: { shadowCapture: capture(), sessionRecords: new SqliteSessionRecords(other) } });
    const rig = setup.rigRepo.createRig("split-capture");
    setup.rigRepo.addNode(rig.id, logicalId("worker"), { runtime: "stub" });
    expect((await setup.app.request(`/api/rigs/${rig.id}/nodes?full=true`)).status).toBe(500);
    expect((await setup.app.request(`/api/rigs/${rig.id}/nodes/worker`)).status).toBe(500);
    expect((await setup.app.request(`/api/rigs/${rig.id}/graph?full=true`)).status).toBe(500);
    const disabled = createTestApp(db, { tmux, appDeps: { sessionRecords: new SqliteSessionRecords(other) } });
    expect((await disabled.app.request(`/api/rigs/${rig.id}/nodes?full=true`)).status).toBe(200);
    expect((await disabled.app.request(`/api/rigs/${rig.id}/nodes/worker`)).status).toBe(200);
    expect((await disabled.app.request(`/api/rigs/${rig.id}/graph?full=true`)).status).toBe(200);
  } finally { other.close(); db.close(); }
});
