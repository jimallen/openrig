import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import ts from "typescript";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteBootstrapRecords } from "../src/adapters/sqlite-bootstrap-records.js";
import { SqliteCeremonyEvidence } from "../src/adapters/sqlite-ceremony-evidence.js";
import { SqliteNativeEndpoints } from "../src/adapters/sqlite-native-endpoints.js";
import { BootstrapRepository } from "../src/domain/bootstrap-repository.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) if (db.open) db.close();
});

function readInterfaceProp(relPath: string, interfaceName: string, propName: string): string {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true);
  let found: string | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === interfaceName) {
      for (const member of node.members) {
        if (ts.isPropertySignature(member) && ts.isIdentifier(member.name) && member.name.text === propName && member.type) {
          found = member.type.getText(sf);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!found) throw new Error(`${interfaceName}.${propName} not found in ${relPath}`);
  return found;
}

function countIdentifierCalls(relPath: string, calleeName: string): number {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true);
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === calleeName) {
      count += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return count;
}

describe("workspaces-pocg.27 Slice 5: Bootstrap, Native Endpoints & Health Ceremony Read Rows", () => {
  it("pins all 5 Slice 5 port row fields to TimeText and verifies adapter boundary minting", () => {
    expect(readInterfaceProp("../src/domain/bootstrap-repository.ts", "BootstrapRunRow", "created_at")).toBe("TimeText");
    expect(readInterfaceProp("../src/domain/bootstrap-repository.ts", "BootstrapRunRow", "applied_at")).toBe("TimeText | null");
    expect(readInterfaceProp("../src/domain/bootstrap-repository.ts", "BootstrapActionRow", "created_at")).toBe("TimeText");
    expect(readInterfaceProp("../src/domain/health/ceremony-evidence.ts", "CeremonyWorkflowReceipt", "at")).toBe("TimeText");
    expect(readInterfaceProp("../src/domain/native-endpoints.ts", "NativeEndpointRow", "registered_at")).toBe("TimeText");

    expect(countIdentifierCalls("../src/adapters/sqlite-bootstrap-records.ts", "timeTextOf")).toBeGreaterThanOrEqual(3);
    expect(countIdentifierCalls("../src/adapters/sqlite-ceremony-evidence.ts", "timeTextOf")).toBeGreaterThanOrEqual(1);
  });

  it("SqliteBootstrapRecords and BootstrapRepository preserve canonical, SQLite-UTC, empty, damaged, and null timestamps verbatim", () => {
    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    const records = new SqliteBootstrapRecords(db);
    const repo = new BootstrapRepository(records);

    const cases: Array<{ id: string; createdAt: string; appliedAt: string | null }> = [
      { id: "run-iso", createdAt: "2026-11-23T10:00:00.250Z", appliedAt: "2026-11-23T10:05:00.000Z" },
      { id: "run-sqlite", createdAt: "2026-11-23 10:00:00", appliedAt: "2026-11-23 10:05:00" },
      { id: "run-damaged", createdAt: "not-a-date", appliedAt: "" },
      { id: "run-null", createdAt: "", appliedAt: null },
    ];

    for (const c of cases) {
      db.prepare("INSERT INTO bootstrap_runs (id, source_kind, source_ref, status, created_at, applied_at) VALUES (?, 'local', 'spec.yaml', 'planned', ?, ?)")
        .run(c.id, c.createdAt, c.appliedAt);
      db.prepare("INSERT INTO bootstrap_actions (id, bootstrap_id, seq, action_kind, status, created_at) VALUES (?, ?, 1, 'runtime_check', 'completed', ?)")
        .run(`act-${c.id}`, c.id, c.createdAt);

      const rawRun = records.findRun(c.id);
      expect(rawRun?.created_at, c.id).toBe(c.createdAt);
      expect(rawRun?.applied_at, c.id).toBe(c.appliedAt);

      const run = repo.getRun(c.id);
      expect(run?.createdAt, c.id).toBe(c.createdAt);
      expect(run?.appliedAt, c.id).toBe(c.appliedAt);

      const rawAction = records.findAction(`act-${c.id}`);
      expect(rawAction?.created_at, c.id).toBe(c.createdAt);

      const actions = repo.getRunActions(c.id);
      expect(actions[0]?.createdAt, c.id).toBe(c.createdAt);
    }

    const listed = records.listRuns();
    expect(listed).toHaveLength(cases.length);
    for (const c of cases) {
      const hit = listed.find((r) => r.id === c.id);
      expect(hit?.created_at, c.id).toBe(c.createdAt);
      expect(hit?.applied_at, c.id).toBe(c.appliedAt);
    }
  });

  it("SqliteCeremonyEvidence.workflowReceipts preserves canonical, SQLite-UTC, and non-canonical receipt timestamps verbatim as TimeText", () => {
    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO workflow_instances(instance_id, workflow_name, workflow_version, created_by_session, created_at) VALUES ('run', 'journey', '1', 'owner@rig', '2026-09-05T12:00:00.000Z')").run();
    db.prepare("INSERT INTO queue_items(qitem_id, ts_created, ts_updated, source_session, destination_session, state, body) VALUES ('root', '2026-09-05', '2026-09-05', 'a@rig', 'b@rig', 'pending', 'x')").run();
    const insertTrail = db.prepare("INSERT INTO workflow_step_trails(trail_id, instance_id, step_id, step_role, prior_qitem_id, closure_reason, actor_session, closed_at, closure_evidence_json) VALUES (?, 'run', 'step', 'role', ?, 'done', 'actor', ?, null)");
    const root = qitemId("root");
    insertTrail.run("t-sqlite", root, "2026-09-05 12:00:00");
    insertTrail.run("t-iso", root, "2026-09-05T12:00:15.250Z");
    insertTrail.run("t-text", root, "2026-09-05T12:00:30.000Z?");

    const evidence = new SqliteCeremonyEvidence(db);
    const inWindow = evidence.workflowReceipts([root], "2026-09-05T12:00:00.000Z", "2026-09-05T12:00:30.000Z");
    expect(inWindow.map((r) => [r.trailId, r.at])).toEqual([
      ["t-iso", "2026-09-05T12:00:15.250Z"],
      ["t-sqlite", "2026-09-05 12:00:00"],
    ]);

    const fallback = evidence.workflowReceipts([root], "2026-09-05T12:00:00.000Z", "2026-09-05T12:00:30.000Z?");
    expect(fallback.map((r) => [r.trailId, r.at])).toEqual([
      ["t-iso", "2026-09-05T12:00:15.250Z"],
      ["t-text", "2026-09-05T12:00:30.000Z?"],
    ]);
  });

  it("SqliteNativeEndpoints preserves canonical, SQLite-UTC, empty, and damaged registered_at texts verbatim via TimeText write / StoredTime read", () => {
    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'rig1')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-a', 'rig-1', 'dev.impl', 'claude-code')").run();
    const endpoints = new SqliteNativeEndpoints(db);
    const nid = mintNodeId("node-a");

    const cases: Array<{ raw: string; expectedAt: string | null }> = [
      { raw: "2026-10-30T12:00:00.250Z", expectedAt: "2026-10-30T12:00:00.250Z" },
      { raw: "2026-10-30 12:00:00", expectedAt: "2026-10-30T12:00:00.000Z" },
      { raw: "not-a-date", expectedAt: null },
      { raw: "", expectedAt: null },
    ];

    for (const c of cases) {
      endpoints.upsert({
        node_id: nid,
        session_name: mintSessionName("dev-impl@rig1"),
        generation: "gen-1",
        socket_path: "/tmp/s.sock",
        transcript_path: null,
        claude_pid: 4242,
        exec_path: "/bin/claude",
        claude_version: "2.1.314",
        probe_result: "pass",
        name_envelope: 1,
        registeredAtText: timeTextOf(c.raw),
      });
      const snap = endpoints.get(nid);
      expect(snap?.registration, c.raw).toEqual({ text: c.raw, at: c.expectedAt });
    }
  });
});
