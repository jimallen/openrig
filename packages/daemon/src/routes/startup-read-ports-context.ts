import type { StartupReadPorts } from "../domain/seat-startup-records.js";

export type { StartupReadPorts };

declare module "hono" {
  interface ContextVariableMap {
    startupReadPorts: StartupReadPorts;
  }
}
