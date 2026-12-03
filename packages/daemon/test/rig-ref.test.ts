import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
// OF-135: how advice names a rig (rigAdviceHandle) and how a seat ref's rig part resolves (seatRefRigs). Advice gives the
// rig's name while that name reaches it and only it, else its id; the precedence it mirrors is an exact id first (archived
// included), then a name among unarchived rigs (cli/src/rig-handle.ts).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { rigAdviceHandle, seatRefRigs } from "../src/domain/rig-ref.js";
import { dbRigLookup } from "../src/adapters/sqlite-rig-ref-lookup.js";
import { liveSeatGateInputs } from "../src/domain/restore-seat-gates.js";
import { SqliteBundleInstallFacts } from "../src/adapters/sqlite-bundle-install-facts.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

describe("rig refs and the rig advice names (OF-135)", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  beforeEach(() => { db = createFullTestDb(); rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)); });
  afterEach(() => db.close());

  it.each(["repository", "database"] as const)("advice by %s: the name while it reaches this rig alone, else the id", (via) => {
    const handle = (rigId: string, name: string) => via === "repository" ? rigAdviceHandle(rigRepo, mintRigId(rigId), name) : rigAdviceHandle(dbRigLookup(db), mintRigId(rigId), name);
    const solo = rigRepo.createRig("solo");
    expect(handle(solo.id, "solo")).toBe("solo");

    const twinA = rigRepo.createRig("twin");
    const twinB = rigRepo.createRig("twin");
    expect([handle(twinA.id, "twin"), handle(twinB.id, "twin")]).toEqual([twinA.id, twinB.id]);

    // This rig archived and another unarchived rig carries the name: the name would reach the other rig.
    const old = rigRepo.createRig("reused");
    rigRepo.archiveRig(old.id);
    const current = rigRepo.createRig("reused");
    expect(handle(old.id, "reused")).toBe(old.id);
    expect(handle(current.id, "reused")).toBe("reused"); // the archived namesake does not make the name ambiguous

    // A rig whose name is another rig's id: an id wins, so that name reaches the other rig.
    const target = rigRepo.createRig("target");
    const lookalike = rigRepo.createRig(target.id);
    expect(handle(lookalike.id, target.id)).toBe(lookalike.id);
  });

  it("advice gives the id when the rigs cannot be read", () => {
    const broken = { findRigById: () => { throw new Error("db gone"); }, findUnarchivedRigsByName: () => [] };
    expect(rigAdviceHandle(broken, mintRigId("rig-id-1"), "solo")).toBe("rig-id-1");
  });

  it("dbRigLookup reads ids across archived rigs and names among unarchived ones, as the repository does", () => {
    const rig = rigRepo.createRig("arch");
    rigRepo.archiveRig(rig.id);
    expect(dbRigLookup(db).findRigById(rig.id)).toEqual(rigRepo.findRigById(rig.id));
    expect(dbRigLookup(db).findRigById(rig.id)?.archived).toBe(true);
    expect(dbRigLookup(db).findUnarchivedRigsByName("arch")).toEqual([]);
    expect(dbRigLookup(db).findRigById("no-such-rig")).toBeNull();
  });

  it("reads the pre-archive schema and falls back to the id on a closed database", () => {
    const old = new Database(":memory:");
    old.exec("CREATE TABLE rigs (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT)");
    old.prepare("INSERT INTO rigs VALUES (?, ?, ?, ?)").run("old", "legacy", "2026-01-01 00:00:00", "2026-01-01 00:00:00");
    const refs = dbRigLookup(old);
    expect(rigAdviceHandle(refs, mintRigId("old"), "legacy")).toBe("legacy");
    old.close();
    expect(rigAdviceHandle(refs, mintRigId("old"), "legacy")).toBe("old");
  });

  it("restore advice uses the guarded rig connection even with different startup lookup wiring", () => {
    const other = createFullTestDb();
    try {
      const target = rigRepo.createRig("connected");
      expect(rigRepo.rigRefs).toBe(rigRepo.rigRefs);
      const otherRepo = new RigRepository(new SqliteRigRepositoryRecords(other));
      otherRepo.createRig("connected");
      otherRepo.createRig("connected");
      const receiver = { db, rigRepo, rigNames: { refs: dbRigLookup(other) }, adviceStartupFrom: () => undefined };
      const command = Reflect.get(RestoreOrchestrator.prototype, "freshStartCommand") as unknown as (...args: unknown[]) => string;
      expect(Reflect.apply(command, receiver, [target.id, { rig: { name: "connected" } }, mintLogicalId("dev.impl")]))
        .toBe(`rig seat launch 'dev.impl@connected' --fresh --reason "<why>"`);
    } finally { other.close(); }
  });

  it("the repository lookup reads its own connection and sees uncommitted changes", () => {
    const other = createFullTestDb();
    try {
      const target = rigRepo.createRig("connected");
      const otherRepo = new RigRepository(new SqliteRigRepositoryRecords(other));
      otherRepo.createRig("connected");
      otherRepo.createRig("connected");
      expect(rigAdviceHandle(rigRepo.rigRefs, target.id, "connected")).toBe("connected");
      expect(rigAdviceHandle(dbRigLookup(other), target.id, "connected")).toBe(target.id);
      db.transaction(() => {
        rigRepo.createRig("connected");
        expect(rigAdviceHandle(rigRepo.rigRefs, target.id, "connected")).toBe(target.id);
      })();
    } finally { other.close(); }
  });

  it("a seat ref's rig part: an id first (none if archived), else unarchived rigs by name", () => {
    const real = rigRepo.createRig("real");
    const lookalike = rigRepo.createRig(real.id);
    expect(seatRefRigs(rigRepo, real.id).map((r) => r.id)).toEqual([real.id]);
    expect(seatRefRigs(rigRepo, "real").map((r) => r.id)).toEqual([real.id]);
    rigRepo.archiveRig(real.id);
    expect(seatRefRigs(rigRepo, real.id)).toEqual([]); // archived: no seat, and not the rig named like the id
    expect(lookalike.name).toBe(real.id);
  });

  it("bundle-install advice: rig up names the team by its handle, rig ps --rig keeps the name it matches (review-x2 F2)", () => {
    const other = rigRepo.createRig("someone-else");
    const team = rigRepo.createRig(other.id); // the team's name is another rig's id, so `rig up` must use the team's id
    const [useIt] = new SqliteBundleInstallFacts(db, inventoryOver(db)).contextOf(other.id, { name: other.id, version: null, source: "/b.rigbundle" }).resolutions;
    expect(useIt).toContain(`rig ps --rig ${other.id} --nodes`);
    expect(useIt).toContain(`rig up --existing ${team.id}`);
  });

  it("the seat gates' advice names a rig that shares its name by id (restore and restore-check both use these inputs)", () => {
    const solo = rigRepo.createRig("solo");
    const soloNode = rigRepo.addNode(solo.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    expect(liveSeatGateInputs({ ...testSeatStartupPorts(db), rigRepo }, { rigId: solo.id, fallbackRigName: "x" })({ id: soloNode.id, logicalId: mintLogicalId("dev.impl") }).rigName).toBe("solo");
    const twin = rigRepo.createRig("twin");
    const twinNode = rigRepo.addNode(twin.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    rigRepo.createRig("twin");
    expect(liveSeatGateInputs({ ...testSeatStartupPorts(db), rigRepo }, { rigId: twin.id, fallbackRigName: "x" })({ id: twinNode.id, logicalId: mintLogicalId("dev.impl") }).rigName).toBe(twin.id);
  });
});
