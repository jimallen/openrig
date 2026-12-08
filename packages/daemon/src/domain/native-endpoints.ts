import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";
import type { StoredTime, TimeText } from "./time-values.js";

export interface NativeEndpointRow {
  nodeId: NodeId;
  sessionName: SessionName | null;
  generation: string | null;
  socketPath: string | null;
  transcriptPath: string | null;
  claudePid: number | null;
  execPath: string | null;
  claudeVersion: string | null;
  probeResult: string | null;
  /** True when the binary parses the sender-name envelope. */
  nameEnvelope?: boolean | null;
  registeredAt: TimeText;
}

/** The endpoint facts and the registration time needed to identify the previously proven process. */
export type NativeEndpointSnapshot = Omit<NativeEndpointRow, "registeredAt"> & { registration: StoredTime };
export type NativeEndpointWrite = Omit<NativeEndpointRow, "registeredAt" | "nameEnvelope"> & { nameEnvelope: boolean | null; registeredAtText: TimeText };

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
