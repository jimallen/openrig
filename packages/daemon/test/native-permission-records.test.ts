// workspaces-pocg.15.4: NativePermissionStore decides; its records come through the NativePermissionRecords port. The domain rows drive
// the store through an in-memory fake of the port; the adapter rows run the SQLite records on a migrated database.
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import type { NativePermissionRecords } from "../src/domain/native-permission-records.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { nodeId } from "../src/domain/node-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

const NODE = nodeId("node-1");
const RIG = rigId("rig-1");
const unavailable = (): never => { throw new Error("no such table"); };

/** A fake of the port: no selection, no launch-default facts, unless a row says otherwise. */
function records(over: Partial<NativePermissionRecords>): NativePermissionRecords {
  return {
    selectionOf: () => null,
    saveSelection: () => { throw new Error("unexpected save"); },
    clearSelection: () => { throw new Error("unexpected clear"); },
    launchDefaultFactsOf: () => undefined,
    nodePolicyOf: () => undefined,
    rigPolicyOf: () => undefined,
    sharesConnectionWith: () => true,
    ...over,
  };
}

describe("NativePermissionStore over its records port (workspaces-pocg.15.4)", () => {
  it("a rig lookup that fails after the node lookup keeps the node's own declaration", () => {
    const store = new NativePermissionStore(records({
      nodePolicyOf: () => ({ permissionPolicy: "custom-policy", launchPosture: "full_bypass", rigId: RIG }),
      rigPolicyOf: unavailable,
    }));
    expect(store.resolve(NODE, "claude-code")).toEqual({ effectiveMode: "full_bypass", source: "member_spec", launchPosture: "full_bypass" });
  });

  it("a node lookup that fails resolves to the system default", () => {
    const store = new NativePermissionStore(records({ nodePolicyOf: unavailable, launchDefaultFactsOf: unavailable }));
    expect(store.resolve(NODE, "claude-code")).toEqual({ effectiveMode: "acceptEdits", source: "system_default", launchPosture: "floor" });
  });

  it("a launch-default lookup that fails keeps the existing permission path", () => {
    const store = new NativePermissionStore(records({ launchDefaultFactsOf: unavailable }));
    expect(store.launchOverride(NODE, "codex")).toMatchObject({ kernelAuthority: false, teamPermissionDefault: false });
  });

  it("the kernel's facts give the kernel default, and a named Codex profile keeps its meaning", () => {
    const kernel = { rigName: "kernel", memberPolicy: null, rigPolicy: null, codexProfile: null };
    expect(new NativePermissionStore(records({ launchDefaultFactsOf: () => kernel })).launchOverride(NODE, "codex"))
      .toEqual({ kernelAuthority: true, teamPermissionDefault: false, launchPosture: "full_bypass" });
    expect(new NativePermissionStore(records({ launchDefaultFactsOf: () => ({ ...kernel, codexProfile: "named" }) })).launchOverride(NODE, "codex"))
      .toMatchObject({ kernelAuthority: false, teamPermissionDefault: false });
  });

  it.each([
    ["a runtime the store does not know", "pi", "floor"],
    ["a mode that is not a plain name", "claude-code", "auto; rm"],
    ["a Codex mode other than floor or full_bypass", "codex", "auto"],
  ])("a stored selection with %s refuses the launch", (_case, runtime, mode) => {
    const store = new NativePermissionStore(records({
      selectionOf: () => ({ runtime, mode, actor: "op", reason: "r", updatedAt: timeTextOf("2031-03-04 05:06:07") }),
    }));
    expect(() => store.read(NODE)).toThrow("Invalid persisted native permission selection; launch refused.");
  });
});

describe("SqliteNativePermissionRecords (workspaces-pocg.15.4)", () => {
  const opened: Database.Database[] = [];
  afterEach(() => { for (const db of opened.splice(0)) db.close(); });
  function fixture() {
    const db = new Database(":memory:"); opened.push(db); db.pragma("foreign_keys = ON"); migrate(db, ALL_MIGRATIONS);
    const repo = new RigRepository(new SqliteRigRepositoryRecords(db)); const rig = repo.createRig("permissions");
    const node = repo.addNode(rig.id, mintLogicalId("dev.owner"), { runtime: "codex", cwd: "/inert/project" });
    return { db, rig: rig.id, node: node.id, store: new NativePermissionStore(new SqliteNativePermissionRecords(db)) };
  }
  const storedText = (db: Database.Database) =>
    (db.prepare("SELECT updated_at FROM node_permission_selections").all() as { updated_at: string }[]).map((row) => row.updated_at);

  it("a saved selection's time is SQLite's datetime('now') text, and a read gives that text back verbatim", () => {
    const f = fixture();
    f.store.write(f.node, { runtime: "codex", mode: "full_bypass" }, "op", "first");
    const [saved] = storedText(f.db);
    expect(saved).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    f.db.prepare("UPDATE node_permission_selections SET updated_at = ?").run("2031-03-04 05:06:07");
    expect(f.store.read(f.node)).toEqual({ runtime: "codex", mode: "full_bypass", actor: "op", reason: "first", updatedAt: "2031-03-04 05:06:07" });
  });

  it("each seat reads its own selection: a sibling seat with none reads none (workspaces-pocg.15.4 N2)", () => {
    const f = fixture();
    f.store.write(f.node, { runtime: "codex", mode: "full_bypass" }, "op", "first");
    const sibling = new RigRepository(new SqliteRigRepositoryRecords(f.db)).addNode(f.rig, mintLogicalId("dev.sibling"), { runtime: "codex", cwd: "/inert/project" });
    const records = new SqliteNativePermissionRecords(f.db);
    expect(records.selectionOf(sibling.id)).toBeNull();
    expect(records.selectionOf(f.node)).toMatchObject({ runtime: "codex", mode: "full_bypass", actor: "op", reason: "first" });
  });

  it("a second save replaces the first in place and stamps the time again; clearing removes the row", () => {
    const f = fixture();
    f.store.write(f.node, { runtime: "codex", mode: "full_bypass" }, "op", "first");
    f.db.prepare("UPDATE node_permission_selections SET updated_at = ?").run("2031-03-04 05:06:07");
    f.store.write(f.node, { runtime: "codex", mode: "floor" }, "second-op", "second");
    const rows = f.db.prepare("SELECT runtime, mode, actor, reason FROM node_permission_selections").all();
    expect(rows).toEqual([{ runtime: "codex", mode: "floor", actor: "second-op", reason: "second" }]);
    expect(storedText(f.db)[0]).not.toBe("2031-03-04 05:06:07");
    f.store.write(f.node, null, "op", "clear");
    expect(storedText(f.db)).toEqual([]);
  });
});
