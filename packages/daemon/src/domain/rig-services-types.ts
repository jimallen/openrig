// workspaces-pocg.10.11: Pure Rig Services & EnvReceipt value/DTO types extracted from domain/types.ts.
import type { RigId } from "./rig-id.js";
import type { Instant, StoredTime } from "./time-values.js";

export interface RigServicesWaitTarget {
  service?: string | undefined;
  condition?: "healthy" | undefined;
  url?: string | undefined;
  tcp?: string | undefined;
}

interface RigServicesSurfaceUrl {
  name: string;
  url: string;
}

interface RigServicesSurfaceCommand {
  name: string;
  command: string;
}

export interface RigServicesSurface {
  urls?: RigServicesSurfaceUrl[] | undefined;
  commands?: RigServicesSurfaceCommand[] | undefined;
}

export interface RigServicesCheckpointHook {
  id: string;
  exportCommand: string;
  importCommand?: string | undefined;
}

export interface RigServicesSpec {
  kind: "compose";
  composeFile: string;
  projectName?: string;
  profiles?: string[] | undefined;
  downPolicy?: "leave_running" | "down" | "down_and_volumes" | undefined;
  waitFor?: RigServicesWaitTarget[] | undefined;
  surfaces?: RigServicesSurface | undefined;
  checkpoints?: RigServicesCheckpointHook[] | undefined;
}

export interface EnvReceipt {
  kind: "compose";
  composeFile: string;
  projectName: string;
  services: Array<{ name: string; status: string; health?: string | null }>;
  waitFor: Array<{ target: RigServicesWaitTarget; status: "healthy" | "unhealthy" | "pending"; detail?: string | null }>;
  /** When the daemon read the compose state, off its own clock (workspaces-pocg.15.3). A stored receipt holds it as the text toISOString wrote. */
  capturedAt: Instant;
}

export interface RigServicesRecord {
  rigId: RigId;
  kind: "compose";
  specJson: string;
  rigRoot: string;
  composeFile: string;
  projectName: string;
  latestReceiptJson: string | null;
  /** The row's text, read through storedTimeOf in the adapter (workspaces-yn3o.3). */
  createdAt: StoredTime;
  updatedAt: StoredTime;
}
