import type { StartupReadPorts } from "../domain/seat-startup-records.js";

declare module "hono" {
  interface ContextVariableMap {
    startupReadPorts: StartupReadPorts;
  }
}
