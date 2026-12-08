// workspaces-pocg.10.11: Pure Rig Services & EnvReceipt value/DTO types extracted from domain/types.ts.
import type { RigId } from "./rig-id.js";
import type { Instant, StoredTime } from "./time-values.js";

export interface RigServicesWaitTarget {
  service?: string;
  condition?: "healthy";
  url?: string;
  tcp?: string;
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
  urls?: RigServicesSurfaceUrl[];
  commands?: RigServicesSurfaceCommand[];
}

export interface RigServicesCheckpointHook {
  id: string;
  exportCommand: string;
  importCommand?: string;
}

export interface RigServicesSpec {
  kind: "compose";
  composeFile: string;
  projectName?: string;
  profiles?: string[];
  downPolicy?: "leave_running" | "down" | "down_and_volumes";
  waitFor?: RigServicesWaitTarget[];
  surfaces?: RigServicesSurface;
  checkpoints?: RigServicesCheckpointHook[];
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
