import type { MiddlewareHandler } from "hono";
import type { InventoryRequestObservation, QueryObservation, RequestPhaseObserver } from "../domain/request-phase-observer.js";
import { requestPhaseHandleFor } from "../adapters/node-request-arrival.js";

// The HTTP edge of RequestPhaseObserver (workspaces-egy6.2: moved out of the domain, where it named Hono's Context and MiddlewareHandler).
// The observer owns the trace and the phases; this file only reads Hono's request into them and carries the observation to the handlers.

/** Mounted ahead of the route table: binds the request's observation (if the Node listener admitted it) and marks Hono's enter and exit. */
export function requestPhaseMiddleware(observer: RequestPhaseObserver): MiddlewareHandler {
  return async (c, next) => {
    const raw = (c.env as { incoming?: object } | undefined)?.incoming;
    const handle = raw ? requestPhaseHandleFor(raw) : undefined;
    const observation = handle ? observer.begin(handle) : undefined;
    if (!observation) { await next(); return; }
    c.set("inventoryRequestObservation", observation);
    observation.enter();
    try { await next(); }
    finally { observation.exit({ status: c.res.status, failed: Boolean(c.error) }); }
  };
}

/** What this edge reads of Hono's Context: the one request variable it sets, the admitted request's observation. */
interface ObservationHolder { get(key: "inventoryRequestObservation"): InventoryRequestObservation | undefined }

function observation(c: ObservationHolder): InventoryRequestObservation | undefined {
  return c.get("inventoryRequestObservation");
}

export const observeInventoryHandler: MiddlewareHandler = async (c, next) => {
  const bound = observation(c);
  bound?.handlerEnter();
  try { await next(); }
  finally { bound?.handlerExit({ status: c.res.status, failed: Boolean(c.error) }); }
};

export function observeInventoryQuery(c: ObservationHolder): QueryObservation | undefined {
  return observation(c)?.query;
}
