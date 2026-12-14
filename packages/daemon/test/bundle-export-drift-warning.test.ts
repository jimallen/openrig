// Build B — the bundle-export drift warning, tested against a REAL database.
//
// The domain comparator is pinned separately; what is unproven there is the WIRING: does the export
// path find the running rig BY NAME, read its live seats, and stay silent in every case where there
// is genuinely nothing to say? A warning that fires on a brand-new rig being authored would be
// noise on every first export, and noise is how a real warning gets skipped.
//
// workspaces-zhm5: these rows used to call the route's `describeSpecLiveDrift`, a never-throws wrapper that had no production caller since
// 374e945e7 replaced it in the create route with `assessSpecLiveDrift` + `bundleExportWarning` (the same sentence). They now go through exactly what
// the create route calls, so the sentence the operator reads is pinned here word for word: the wrapper and its reporting-only contract are gone, and
// enforcement's own contract (a failed read fails closed) is pinned at the domain and at the route (bundle-create-drift-refusal.test.ts).

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { assessSpecLiveDrift } from "../src/domain/bundle/bundle-export-conformance.js";
import { bundleExportWarning } from "../src/domain/spec-live-conformance.js";
import { SqliteLiveRigTopology } from "../src/adapters/sqlite-live-rig-topology.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

const SPEC = {
  name: "drift-rig",
  pods: [{ id: "orch", members: [{ id: "lead" }] }, { id: "dev", members: [{ id: "driver" }] }],
};
// two pods, THREE seats: the spec's pod and seat counts differ, so a banner that swapped them could not pass for right
const SPEC_THREE_SEATS = {
  name: "drift-rig",
  pods: [{ id: "orch", members: [{ id: "lead" }] }, { id: "dev", members: [{ id: "driver" }, { id: "qa" }] }],
};

describe("bundle export — spec-vs-live drift warning", () => {
  let db: Database.Database;
  let repo: RigRepository;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    repo = new RigRepository(new SqliteRigRepositoryRecords(db));
  });
  afterEach(() => db.close());

  function seedRig(name: string, logicalIds: string[]): string {
    const rigId = `rig-${name}`;
    db.prepare("INSERT INTO rigs (id, name, created_at, updated_at) VALUES (?,?,datetime('now'),datetime('now'))").run(rigId, name);
    for (const [i, lid] of logicalIds.entries()) {
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?,?,?)").run(`${rigId}-n${String(i)}`, rigId, lid);
    }
    return rigId;
  }

  /** What the create route says: the structured assessment against the persisted topology, then its one-line banner. */
  function warningFor(rawParsed: unknown, rigRepo: RigRepository | undefined): string | null {
    const result = assessSpecLiveDrift(rawParsed, rigRepo ? new SqliteLiveRigTopology(db, rigRepo) : undefined);
    return result ? bundleExportWarning(result) : null;
  }

  it("WARNS, naming the pods the bundle would silently drop, in these exact words", () => {
    seedRig("drift-rig", ["orch.lead", "dev.driver", "dev50.driver", "dev50.qa"]);
    expect(warningFor(SPEC, repo)).toBe(
      "WARNING: this bundle describes the SPEC, not the live rig — spec declares 2 pods/2 seats; live rig has 3/4; "
      + "pods running but ABSENT FROM THE SPEC: dev50; seats absent from the spec: dev50.driver, dev50.qa. "
      + "The bundle will instantiate 2 pods/2 seats.",
    );
  });

  it("says the spec's own pod and seat counts the right way round (2 pods/3 seats), and names the seat declared but not running", () => {
    seedRig("drift-rig", ["orch.lead", "dev.driver", "dev50.driver", "dev50.qa"]);
    expect(warningFor(SPEC_THREE_SEATS, repo)).toBe(
      "WARNING: this bundle describes the SPEC, not the live rig — spec declares 2 pods/3 seats; live rig has 3/4; "
      + "pods running but ABSENT FROM THE SPEC: dev50; seats absent from the spec: dev50.driver, dev50.qa; "
      + "seats declared but not running: dev.qa. The bundle will instantiate 2 pods/3 seats.",
    );
  });

  it("SILENT when the running rig matches the spec", () => {
    seedRig("drift-rig", ["orch.lead", "dev.driver"]);
    expect(warningFor(SPEC, repo)).toBeNull();
  });

  it("SILENT when no rig of that name is running — authoring a NEW rig is not drift", () => {
    seedRig("some-other-rig", ["orch.lead", "dev.driver", "dev50.driver"]);
    expect(warningFor(SPEC, repo)).toBeNull();
  });

  // SUPERSEDED 2026-08-12, and the old expectation is kept named here rather than deleted.
  //
  // Build B shipped this as `SILENT for a legacy non-pod-aware spec` — a deliberate scope limit, not
  // a property of legacy specs. It was wrong in the way that matters: a v1 spec exports through the
  // same create endpoint and produces the same confidently-wrong artifact, so silence there was the
  // defect wearing a passing test. Legacy now compares too (flat `nodes:` ids against flat
  // `logical_id`s), and the route refuses a legacy spec that would drop live seats.
  it("WARNS for a legacy non-pod-aware spec — the format never made the drift safe", () => {
    seedRig("drift-rig", ["orch.lead", "dev.driver", "dev50.driver"]);
    const warning = warningFor({ name: "drift-rig", nodes: [{ id: "dev" }] }, repo);
    expect(warning).not.toBeNull();
    expect(warning).toContain("dev.driver");
  });

  // Still silent, and for a reason the legacy change does not touch: with no `name:` there is no rig
  // to look up, so there is nothing to compare against and nothing honest to say.
  it("SILENT for a nameless spec", () => {
    seedRig("drift-rig", ["orch.lead", "dev.driver", "dev50.driver"]);
    expect(warningFor({ pods: SPEC.pods }, repo)).toBeNull();
  });

  it("SILENT when there is no repository at all", () => {
    expect(warningFor(SPEC, undefined)).toBeNull();
  });

  it("says nothing, and does not throw, for a value that is not a rig spec", () => {
    seedRig("drift-rig", ["orch.lead"]);
    for (const bad of [null, undefined, 42, "a string", { name: "drift-rig", pods: "not-an-array" }]) {
      expect(warningFor(bad, repo)).toBeNull();
    }
  });
});
