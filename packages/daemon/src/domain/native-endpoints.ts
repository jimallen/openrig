import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";
import type { Instant, TimeText } from "./time-values.js";

export interface NativeEndpointRow {
  node_id: NodeId;
  session_name: SessionName | null;
  generation: string | null;
  socket_path: string | null;
  transcript_path: string | null;
  claude_pid: number | null;
  exec_path: string | null;
  claude_version: string | null;
  probe_result: string | null;
  /** 1 when the binary parses the sender-name envelope. */
  name_envelope?: number | null;
  registered_at: string;
}

/** A stored registration's original text and the legacy Date.parse reading used by native reinspection. */
export interface LegacyNativeRegistrationTime {
  readonly text: TimeText;
  readonly at: Instant | null;
}

/** The endpoint facts and the registration time needed to identify the previously proven process. */
export type NativeEndpointSnapshot = Omit<NativeEndpointRow, "registered_at"> & { registration: LegacyNativeRegistrationTime };
export type NativeEndpointWrite = Omit<NativeEndpointRow, "registered_at" | "name_envelope"> & { name_envelope: number | null; registeredAtText: TimeText };

export interface NativeEndpointProbeRepair {
  nodeId: NodeId;
  claudePid: number | null;
  was: string | null;
  execPath: string | null;
  version: string | null;
  nameEnvelope: boolean;
}

/** Persistence for the seat's native endpoint and its transcript used by gate reconciliation. */
export interface NativeEndpoints {
  available(): boolean;
  get(nodeId: NodeId): NativeEndpointSnapshot | null;
  upsert(endpoint: NativeEndpointWrite): void;
  repairProbe(input: NativeEndpointProbeRepair): void;
  sessions(): Array<{ seat: SessionName; transcript: string | null }>;
}
