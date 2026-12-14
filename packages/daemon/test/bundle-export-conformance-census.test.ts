import { must } from "./helpers/must.js";
// workspaces-pocg.8 F2: the spec-vs-live export rule in the domain (domain/bundle/bundle-export-conformance.ts), driven through an in-memory
// fake of its one outbound port, with no HTTP and no database; and the SQLite adapter of that port against a real database.
// The route-level behaviour (the 409 text, the stamp) stays pinned by bundle-create-drift-refusal.test.ts and bundle-export-drift-warning.test.ts.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteLiveRigTopology } from "../src/adapters/sqlite-live-rig-topology.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import {
  assessSpecLiveDrift, decideBundleExport, specDivergesFromLive, type LiveRigTopology,
} from "../src/domain/bundle/bundle-export-conformance.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

const POD_SPEC = { name: "r", pods: [{ id: "orch", members: [{ id: "lead" }] }, { id: "dev", members: [{ id: "driver" }] }] };
const LEGACY_SPEC = { name: "r", nodes: [{ id: "lead" }, { id: "driver" }] };

/** a fake port: rigs by name; a name mapped to `new Error` throws on read */
function fakeLive(rigs: Record<string, readonly (string | null)[] | Error>): LiveRigTopology & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    liveLogicalIds(rigName) {
      asked.push(rigName);
      const entry = rigs[rigName];
      if (entry === undefined) return null;
      if (entry instanceof Error) throw entry;
      return entry;
    },
  };
}

describe("assessSpecLiveDrift: what there is to compare", () => {
  it("compares nothing without a port, a name, a known shape, or a rig of that name on record", () => {
    const live = fakeLive({ r: ["orch.lead", "dev.driver"] });
    expect(assessSpecLiveDrift(POD_SPEC, undefined)).toBeNull();
    expect(assessSpecLiveDrift({ pods: POD_SPEC.pods }, live)).toBeNull();
    expect(assessSpecLiveDrift({ name: "", pods: POD_SPEC.pods }, live)).toBeNull();
    expect(assessSpecLiveDrift({ name: "r" }, live)).toBeNull();
    expect(assessSpecLiveDrift({ name: "r", pods: "no" }, live)).toBeNull();
    expect(assessSpecLiveDrift(null, live)).toBeNull();
    expect(assessSpecLiveDrift({ name: "new-rig", pods: POD_SPEC.pods }, live), "authoring a NEW rig is not drift").toBeNull();
    expect(live.asked, "the port is asked only for a spec that could be compared").toEqual(["new-rig"]);
  });

  it("a pod-aware spec that matches the rig conforms; one that differs either way does not (direction is not the test)", () => {
    expect(assessSpecLiveDrift(POD_SPEC, fakeLive({ r: ["orch.lead", "dev.driver"] }))?.conforms).toBe(true);
    const extraLive = assessSpecLiveDrift(POD_SPEC, fakeLive({ r: ["orch.lead", "dev.driver", "dev50.qa"] }));
    expect(extraLive?.conforms).toBe(false);
    expect(extraLive?.seatsMissingFromSpec).toEqual(["dev50.qa"]);
    const missingLive = assessSpecLiveDrift(POD_SPEC, fakeLive({ r: ["orch.lead"] }));
    expect(missingLive?.conforms).toBe(false);
    expect(missingLive?.seatsMissingFromLive).toEqual(["dev.driver"]);
  });

  it("a legacy spec reads the live ids as flat node ids, never as <pod>.<member>", () => {
    expect(assessSpecLiveDrift(LEGACY_SPEC, fakeLive({ r: ["lead", "driver"] }))?.conforms).toBe(true);
    const drift = assessSpecLiveDrift(LEGACY_SPEC, fakeLive({ r: ["lead"] }));
    expect(drift?.conforms).toBe(false);
    expect(drift?.seatsMissingFromLive).toEqual(["driver"]);
  });

  it("a null or blank logical id on record is not a seat", () => {
    expect(assessSpecLiveDrift(POD_SPEC, fakeLive({ r: ["orch.lead", "dev.driver", null, " "] }))?.conforms).toBe(true);
  });

  it("a failed read PROPAGATES: enforcement fails closed, never 'no drift'", () => {
    const boom = new Error("database is locked");
    expect(() => assessSpecLiveDrift(POD_SPEC, fakeLive({ r: boom }))).toThrow(boom);
  });
});

describe("decideBundleExport: the policy as data", () => {
  const diverges = must(assessSpecLiveDrift(POD_SPEC, fakeLive({ r: ["orch.lead"] })));
  const conforms = must(assessSpecLiveDrift(POD_SPEC, fakeLive({ r: ["orch.lead", "dev.driver"] })));

  it("positive controls: the two drifts are what they say", () => {
    expect(diverges.conforms).toBe(false);
    expect(conforms.conforms).toBe(true);
  });
  it("proceeds when there was nothing to compare, or the spec and the rig agree, whatever the operator allowed", () => {
    for (const allow of [false, true]) {
      expect(decideBundleExport(null, allow)).toEqual({ kind: "proceed" });
      expect(decideBundleExport(conforms, allow)).toEqual({ kind: "proceed" });
    }
  });
  it("refuses a divergence the operator did not allow, and carries the drift facts", () => {
    const decision = decideBundleExport(diverges, false);
    expect(decision).toEqual({ kind: "refuse", drift: diverges });
  });
  it("lets a divergence the operator allowed through, stamped", () => {
    expect(decideBundleExport(diverges, true)).toEqual({ kind: "proceed-stamped", drift: diverges });
  });
  it("carries facts only: no sentence for an operator is in any decision", () => {
    for (const decision of [decideBundleExport(diverges, false), decideBundleExport(diverges, true), decideBundleExport(null, false)]) {
      expect(Object.keys(decision).sort()).toEqual(decision.kind === "proceed" ? ["kind"] : ["drift", "kind"]);
      expect(JSON.stringify(decision), "the route owns the refusal, warning and stamp wording").not.toMatch(/Refusing|allow-drift|WARNING|EXPORTED/);
    }
  });
  it("specDivergesFromLive: only a comparison that disagrees diverges", () => {
    expect(specDivergesFromLive(null)).toBe(false);
    expect(specDivergesFromLive(conforms)).toBe(false);
    expect(specDivergesFromLive(diverges)).toBe(true);
  });
});

describe("SqliteLiveRigTopology: the adapter of the port, against a real database", () => {
  function seeded() {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const seedRig = (name: string, ids: string[]) => {
      const rigId = `rig-${name}`;
      db.prepare("INSERT INTO rigs (id, name, created_at, updated_at) VALUES (?,?,datetime('now'),datetime('now'))").run(rigId, name);
      for (const [i, id] of ids.entries()) db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?,?,?)").run(`${rigId}-n${String(i)}`, rigId, id);
    };
    seedRig("r", ["orch.lead", "dev.driver"]);
    seedRig("other", ["x.y"]);
    return { db, adapter: new SqliteLiveRigTopology(db, new RigRepository(new SqliteRigRepositoryRecords(db))) };
  }
  it("reads the logical ids of the rig of that name, and only that rig's", () => {
    const { db, adapter } = seeded();
    expect([...(adapter.liveLogicalIds("r") ?? [])].sort()).toEqual(["dev.driver", "orch.lead"]);
    expect([...(adapter.liveLogicalIds("other") ?? [])]).toEqual(["x.y"]);
    db.close();
  });
  it("says null for a rig that is not on record", () => {
    const { db, adapter } = seeded();
    expect(adapter.liveLogicalIds("nobody")).toBeNull();
    db.close();
  });
  it("lets a failed read throw, so the route fails closed", () => {
    const { db, adapter } = seeded();
    db.prepare("DROP TABLE nodes").run();
    expect(() => adapter.liveLogicalIds("r")).toThrow();
    db.close();
  });
  it("end to end through the domain: the adapter and the policy refuse a drifted spec and let a matching one go", () => {
    const { db, adapter } = seeded();
    expect(decideBundleExport(assessSpecLiveDrift({ name: "r", pods: [{ id: "orch", members: [{ id: "lead" }] }] }, adapter), false).kind).toBe("refuse");
    expect(decideBundleExport(assessSpecLiveDrift(POD_SPEC, adapter), false).kind).toBe("proceed");
    db.close();
  });
});

// Where the rule lives (the census that keeps it out of the route): every source file of the daemon, by a positional predicate.
describe("the export rule is not in the route (workspaces-pocg.8 F2)", () => {
  const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : name.endsWith(".ts") ? [path] : [];
  });
  const SOURCES = walk(SRC).map((path) => ({ path: relative(SRC, path), text: readFileSync(path, "utf8") }));
  const textOf = (path: string) => SOURCES.find((file) => file.path === path)?.text ?? "";

  it("the population is the daemon's whole source (positive control for every row below)", () => {
    expect(SOURCES.length).toBeGreaterThan(500);
    expect(textOf(join("domain", "bundle", "bundle-export-conformance.ts")).length).toBeGreaterThan(0);
    expect(textOf(join("routes", "bundles.ts")).length).toBeGreaterThan(0);
  });
  // The rule is placement, not uniqueness: the nodes statement may live in an adapter (the live-rig topology's, and the seat directory's,
  // which asks the same question for the destination advisory), never in a route or the domain. The adapters are listed exactly, so a new
  // holder has to be named here on purpose.
  const NODES_QUERY = "SELECT logical_id FROM nodes WHERE rig_id = ?";
  it("no file outside adapters/ holds the nodes query, and the adapters that hold it are exactly the two named", () => {
    const holders = SOURCES.filter((file) => file.text.includes(NODES_QUERY)).map((file) => file.path).sort();
    expect(holders.filter((path) => !path.startsWith(`adapters${sep}`)), "a route, the domain or another layer holds the nodes query").toEqual([]);
    expect(holders).toEqual([join("adapters", "sqlite-live-rig-topology.ts"), join("adapters", "sqlite-local-seat-directory.ts")]);
  });
  it("the route defines none of the rule: it assesses, decides and refuses through the domain", () => {
    const route = textOf(join("routes", "bundles.ts"));
    expect(route).not.toMatch(/export function (assessSpecLiveDrift|specDivergesFromLive)\b/);
    expect(route).not.toMatch(/FROM nodes/);
    // 43k2.50.9: the export decision is one step of the create decision, which the route calls; the domain makes the export call.
    expect(route).toMatch(/decideBundleCreateSpec\(/);
    expect(textOf(join("domain", "bundle", "bundle-create-decision.ts"))).toMatch(/decideBundleExport\(/);
  });
  it("the domain module imports only the comparators: no adapter, no database, no route", () => {
    const imports = [...textOf(join("domain", "bundle", "bundle-export-conformance.ts")).matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
    expect(imports).toEqual(["../spec-live-conformance.js"]);
  });
});
