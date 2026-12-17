import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { nodeId } from "../src/domain/node-id.js";
import { probeStoredStartupContext, withOccupantStops } from "../src/domain/restore/restore-check-context.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { activeOccupantAmbiguityError } from "../src/domain/active-occupant.js";
import type { RestoreContextFields } from "../src/domain/seat-startup-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

const seat = nodeId("seat-1");
const decoded = (value: unknown) => ({ ok: true as const, value });
const good: RestoreContextFields = { projectionEntries: decoded([]), resolvedFiles: decoded([]), startupActions: decoded([]), runtime: "codex" };
const probe = (value: RestoreContextFields | null) => probeStoredStartupContext({ restoreContextFields: () => value }, seat);

describe("restore-check stored context", () => {
  it("production composes both readers with the rig database and the route reads no handle", () => {
    const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
    expect(startup).toContain("const composedRigRepo = composeRigRepository(db)");
    expect(startup).toContain("const rigRepo = composedRigRepo.repository");
    const composition = readFileSync(new URL("../src/adapters/compose-rig-repository.ts", import.meta.url), "utf8");
    expect(composition).toContain("this.#connection = new SqliteRigRepositoryRecords(db)");
    expect(composition).toContain("this.repository = new RigRepository(this.#connection)");
    expect(composition).toContain("return new ComposedRigRepository(db)");
    expect(composition).toContain("return ComposedRigRepository.compose(db)");
    expect(startup).toContain("const sessionRecords = new SqliteSessionRecords(db,");
    expect(startup).toContain("const startupStore = sqliteStartupReadPorts(db)");
    const route = readFileSync(new URL("../src/routes/restore-check.ts", import.meta.url), "utf8");
    expect(route).not.toMatch(/rigRepo\s*\.\s*db\b/);
    expect(route).not.toContain('"better-sqlite3"');
  });
  it("restore-check receives the repository composed by startup", () => {
    const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
    const server = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
    const route = readFileSync(new URL("../src/routes/restore-check.ts", import.meta.url), "utf8");
    expect(startup).toContain("createAppWithWebSocket({ ...deps, composedRigRepo })");
    expect(server).toContain("const app = createApp(deps)");
    expect(server).toMatch(/c\.set\("rigRepo", deps\.composedRigRepo\.repository\)/);
    expect(route).toContain('rigRepo: c.get("rigRepo")');
    expect(route).toContain("createRestoreCheckService(deps.rigRepo,");
  });
  it("keeps missing and unreadable-store evidence", () => {
    expect(probe(null)).toEqual({ status: "missing", evidence: "Persisted startup context missing for node seat-1" });
    expect(probeStoredStartupContext({ restoreContextFields: () => { throw new Error("offline"); } }, seat)).toEqual({ status: "probe_error", evidence: "offline" });
  });
  it.each([
    ["resolvedFiles", "resolved_files_json"], ["projectionEntries", "projection_entries_json"], ["startupActions", "startup_actions_json"],
  ] as const)("reports malformed %s with the original field and JSON error", (key, field) => {
    let reason = "";
    try { JSON.parse("{"); } catch (error) { reason = error instanceof Error ? error.message : String(error); }
    expect(probe({ ...good, [key]: { ok: false, reason } })).toEqual({ status: "malformed", evidence: `Persisted startup context JSON parse failed for node seat-1 field ${field}: ${reason}` });
  });
  it("preserves validation order, array checks and invalid projection members", () => {
    expect(probe({ ...good, resolvedFiles: decoded({}), projectionEntries: { ok: false, reason: "bad" } })).toEqual({ status: "malformed", evidence: "Persisted startup context field resolved_files_json is not an array for node seat-1" });
    expect(probe({ ...good, projectionEntries: decoded({}) })).toEqual({ status: "malformed", evidence: "Persisted startup context field projection_entries_json is not an array for node seat-1" });
    expect(probe({ ...good, projectionEntries: decoded([{}]) })).toEqual({ status: "malformed", evidence: "Persisted startup context field projection_entries_json contains an invalid selection member for node seat-1" });
    expect(probe({ ...good, startupActions: decoded({}) })).toEqual({ status: "malformed", evidence: "Persisted startup context field startup_actions_json is not an array for node seat-1" });
  });
  it("maps valid entries and ignores unusable file rows", () => {
    expect(probe({ ...good, resolvedFiles: decoded([{ absolutePath: " /a " }, { absolutePath: "" }]), projectionEntries: decoded([{ absolutePath: " /b ", category: "guide" }]) })).toEqual({
      status: "ok", runtime: "codex", resolvedStartupFiles: [{ absolutePath: "/a", required: true, path: null, deliveryHint: null, ownerRoot: null }],
      projectionEntries: [{ absolutePath: "/b", effectiveId: null, category: "guide", sourcePath: null, resourceType: null }],
    });
  });
  it("uses stopped IDs from the session port to remove an otherwise ambiguous occupant", () => {
    const db = createFullTestDb();
    try {
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = repo.createRig("restore-occupants");
      const node = repo.addNode(rig.id, logicalId("dev.impl"));
      const live = must(repo.getRig(rig.id));
      const session = (id: string, status: string) => ({ id, nodeId: node.id, sessionName: sessionName(`seat-${id}`), status,
        resumeType: null, resumeToken: null, restorePolicy: "resume_if_possible", lastSeenAt: null, createdAt: timeTextOf("2020-01-01"),
        origin: "launched" as const, startupStatus: "ready" as const, startupCompletedAt: null });
      const rows = [session("1", "detached"), session("2", "detached"), session("3", "exited")];
      const events = { freshLaunchEvents: () => [] };
      const occupants = { currentGenerationsOfRig: () => [] };
      const eligibility = { ok: true, blockers: [] };
      const check = (ids: ReadonlySet<string>) => withOccupantStops({ sessionsOfRig: () => rows, deliberatelyStoppedIdsOfRig: () => ids }, events, live, eligibility, occupants);
      expect(check(new Set()).occupantStops).toEqual([`Restore would not start dev.impl (failed): ${activeOccupantAmbiguityError(["1", "2"])}`]);
      expect(check(new Set(["3"]))).toEqual({ ok: true, blockers: [], occupantStops: [] });
    } finally { db.close(); }
  });
});
