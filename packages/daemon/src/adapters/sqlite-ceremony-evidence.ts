import type Database from "better-sqlite3";
import type { QitemId } from "../domain/qitem-id.js";
import { instantOf, storedInstantOf, timeTextOf } from "../domain/time-values.js";
import { storedDayCeiling, storedDayFloor } from "../domain/sqlite-time.js";
import { RowColumnReader } from "../domain/unreadable-row.js";
import type { CeremonyEvidence, CeremonyLineageMember, CeremonyWorkflowReceipt } from "../domain/health/ceremony-evidence.js";

interface Trail { trail_id: string; instance_id: string; step_id: string; prior_qitem_id: QitemId; closure_reason: string; actor_session: string; closed_at: string; closure_evidence_json: string | null }

export class SqliteCeremonyEvidence implements CeremonyEvidence {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  lineageMember(id: QitemId): CeremonyLineageMember | null {
    const row = this.db.prepare("SELECT qitem_id AS qitemId, handed_off_from AS handedOffFrom, tags FROM queue_items WHERE qitem_id = ?")
      .get(id) as { qitemId: QitemId; handedOffFrom: string | null; tags: string | null } | undefined;
    const columns = new RowColumnReader("queue_items", id);
    const tags = columns.json<string[]>("tags", row?.tags ?? "[]") ?? [];
    columns.refuseIfDamaged();
    return row ? { ...row, tags } : null;
  }

  workflowReceipts(memberIds: readonly QitemId[], windowStartText: string, measuredEnd: string): CeremonyWorkflowReceipt[] {
    const windowStart = instantOf(new Date(windowStartText));
    const windowEnd = storedInstantOf(measuredEnd);
    const columns = `SELECT trail_id, instance_id, step_id, prior_qitem_id, closure_reason, actor_session, closed_at, closure_evidence_json FROM workflow_step_trails WHERE prior_qitem_id IN (${memberIds.map(() => "?").join(",")})`;
    const trails: Trail[] = [];
    if (windowEnd === null) {
      trails.push(...this.db.prepare(`${columns} AND closed_at >= ? AND closed_at <= ? ORDER BY trail_id LIMIT 201`)
        .all(...memberIds, windowStartText, measuredEnd) as Trail[]);
    } else {
      const candidates = this.db.prepare(`${columns} AND closed_at >= ? AND closed_at < ? ORDER BY trail_id`)
        .iterate(...memberIds, storedDayFloor(windowStart), storedDayCeiling(windowEnd)) as Iterable<Trail>;
      for (const trail of candidates) {
        const at = storedInstantOf(trail.closed_at);
        const inside = at === null
          ? trail.closed_at >= windowStartText && trail.closed_at <= measuredEnd
          : at >= windowStart && at <= windowEnd;
        if (!inside) continue;
        trails.push(trail);
        if (trails.length > 200) break;
      }
    }
    if (trails.length > 200) throw new Error("health_passive_workflow_receipts_truncated");
    return trails.map((trail) => {
      const columns = new RowColumnReader("workflow_step_trails", trail.trail_id);
      const evidence = columns.json<unknown>("closure_evidence_json", trail.closure_evidence_json);
      columns.refuseIfDamaged();
      return { trailId: trail.trail_id, instanceId: trail.instance_id, stepId: trail.step_id, qitemId: trail.prior_qitem_id,
        closureReason: trail.closure_reason, actor: trail.actor_session, at: timeTextOf(trail.closed_at), evidence };
    });
  }
}
