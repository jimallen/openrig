import { afterEach, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteCeremonyEvidence } from "../src/adapters/sqlite-ceremony-evidence.js";
import { qitemId } from "../src/domain/qitem-id.js";

const connections: ReturnType<typeof createDb>[] = [];
afterEach(() => { for (const db of connections.splice(0)) db.close(); });

it("keeps the exact inclusive instant window and the unreadable-end text fallback", () => {
  const db = createDb(); connections.push(db); migrate(db, ALL_MIGRATIONS);
  db.prepare("INSERT INTO workflow_instances(instance_id,workflow_name,workflow_version,created_by_session,created_at) VALUES('run','journey','1','owner@rig','2026-09-05T12:00:00Z')").run();
  const queueRow = db.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,body) VALUES(?,'2026-09-05','2026-09-05','a@rig','b@rig','pending','x')");
  queueRow.run("root"); queueRow.run("other");
  const add = db.prepare("INSERT INTO workflow_step_trails(trail_id,instance_id,step_id,step_role,prior_qitem_id,closure_reason,actor_session,closed_at,closure_evidence_json) VALUES(?,'run','step','role',?,'done','actor',?,?)");
  const root = qitemId("root");
  add.run("a", root, "2026-09-05 12:00:00", '{"ok":true}');
  add.run("b", root, "2026-09-05T12:00:30.000Z", null);
  add.run("c", root, "2026-09-05T12:00:31.000Z", null);
  add.run("other", "other", "2026-09-05T12:00:10.000Z", null);
  const facts = new SqliteCeremonyEvidence(db);
  const rows = facts.workflowReceipts([root], "2026-09-05T12:00:00.000Z", "2026-09-05T12:00:30.000Z");
  expect(rows.map((row) => row.trailId)).toEqual(["a", "b"]);
  expect(rows[0]).toEqual({ trailId: "a", instanceId: "run", stepId: "step", qitemId: root, closureReason: "done", actor: "actor", at: "2026-09-05 12:00:00", evidence: { ok: true } });
  add.run("text-end", root, "2026-09-05T12:00:30.000Z?", null);
  expect(facts.workflowReceipts([root], "2026-09-05T12:00:00.000Z", "2026-09-05T12:00:30.000Z?").map((row) => row.trailId)).toEqual(["b", "text-end"]);
  db.prepare("UPDATE workflow_step_trails SET closure_evidence_json = '{bad' WHERE trail_id = 'b'").run();
  expect(() => facts.workflowReceipts([root], "2026-09-05T12:00:00.000Z", "2026-09-05T12:00:30.000Z")).toThrow("workflow_step_trails row b is damaged");
});
