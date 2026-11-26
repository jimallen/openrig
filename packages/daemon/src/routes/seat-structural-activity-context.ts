// The request context's typed slot for the structural activity service (workspaces-cit5), the path-judge-context.ts pattern:
// createApp sets the composition root's SeatStructuralActivityService here once per request, and a route that reads it through
// this key needs no cast on the key or the value. Types only: there is no runtime here, no installed global and no default.
import type { SeatStructuralActivityService } from "../domain/seat-structural-activity-service.js";

declare module "hono" {
  interface ContextVariableMap {
    /** The structural (pane) activity service, as the composition root built it. Absent when the app was composed without it. */
    seatStructuralActivityService: SeatStructuralActivityService | undefined;
  }
}
