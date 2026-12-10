// workspaces-pocg.3, hexagonal burn-down: what the service orchestrator and the readiness check need of Docker Compose. The domain declares
// the port and the result shapes; src/adapters/compose-services-adapter.ts `implements` it (it shells out to `docker compose`), and the
// composition root hands it in.

export type ComposeResult =
  | { ok: true }
  | { ok: false; code: string; message: string };

export interface ComposeServiceStatus {
  name: string;
  state: string;
  status: string;
  health: string | null;
}

export interface ComposeStatusResult {
  ok: boolean;
  services: ComposeServiceStatus[];
  error?: string;
}

export interface ComposeLogsResult {
  ok: boolean;
  output: string;
  error?: string;
}

/** The compose project a call is about. */
export interface ComposeProject {
  composeFile: string;
  projectName: string;
  profiles?: string[] | undefined;
}

export interface ComposeServicesPort {
  /** Start the services. Readiness is the readiness check's, not the start's. */
  up(opts: ComposeProject): Promise<ComposeResult>;
  /** Stop them as the policy says; `leave_running` is a deliberate no-op. */
  down(opts: ComposeProject & { policy: "leave_running" | "down" | "down_and_volumes" }): Promise<ComposeResult>;
  status(opts: ComposeProject): Promise<ComposeStatusResult>;
  probeHttp(url: string, timeoutMs?: number): Promise<boolean>;
  probeTcp(target: string, timeoutMs?: number): Promise<boolean>;
}
