import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";
import type { RigId } from "./rig-id.js";
import type { LogicalId } from "./logical-id.js";
import type { RigEventLog } from "./rig-event-log.js";
import type { TimeText } from "./time-values.js";

export interface EligibleSession {
  node_id: NodeId;
  session_id: string;
  session_name: SessionName;
  runtime: string | null;
  resume_token: string | null;
  cwd: string | null;
  startup_status: "pending" | "ready" | "attention_required" | "failed" | null;
  status: string;
  startup_completed_at: TimeText | null;
  binding_id: string | null;
  /** The query admits only these two; a missing binding reads as tmux. */
  binding_attachment_type: "tmux" | "hc";
  binding_session: string | null;
  binding_pane: string | null;
  binding_window: string | null;
  binding_updated_at: TimeText | null;
  generation_uuid: string | null;
  startup_event_seq: number | null;
}


export interface SessionStartupRow {
  id: string; node_id: NodeId; rig_id: RigId; logical_id: LogicalId; startup_status: string; status: string;
  runtime: string | null; resume_token: string | null; tmux_pane: string | null; latest_error_payload: string | null;
}
export interface SeatStartupFacts {
  readsSameEventsAs(events: RigEventLog): boolean;
  contextPollingCandidates(nodeId?: NodeId): EligibleSession[];
  latestSessionNamed(name: string): SessionStartupRow | undefined;
}
