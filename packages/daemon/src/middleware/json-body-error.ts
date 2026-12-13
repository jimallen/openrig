import { Hono, type ErrorHandler, type MiddlewareHandler } from "hono";
import { DeliveryGuardError } from "../domain/seat-delivery-guard.js";
import { UnreadableRowError } from "../domain/unreadable-row.js";

// Errors thrown by c.req.json() while parsing the request body. Kept by
// identity, so no other SyntaxError is ever mistaken for a bad body.
const bodyParseErrors: WeakSet<object> = new WeakSet();

/**
 * Records the error when `c.req.json()` fails to parse the request body. The
 * error itself is rethrown unchanged, so routes that catch a bad body keep
 * their own responses.
 */
export const trackJsonBodyParseErrors: MiddlewareHandler = async (c, next) => {
  const parse = c.req.json.bind(c.req);
  c.req.json = (async () => {
    try {
      return await parse();
    } catch (err) {
      if (err instanceof SyntaxError) bodyParseErrors.add(err);
      throw err;
    }
  });
  await next();
};

/** HTTP 409 response for a domain DeliveryGuardError (lives at the HTTP edge, never in src/domain). */
export function deliveryGuardErrorResponse(err: DeliveryGuardError): Response {
  return Response.json({ ok: false, code: err.code, error: err.message }, { status: 409 });
}

/** HTTP 422 response for a domain UnreadableRowError (lives at the HTTP edge, never in src/domain). */
export function unreadableRowErrorResponse(err: UnreadableRowError): Response {
  return new Response(JSON.stringify({ error: err.message, code: err.code, table: err.table, rowId: err.rowId, columns: err.columns }), {
    status: 422,
    headers: { "content-type": "application/json" },
  });
}

/**
 * App-level error handler. Routes that read their body with a bare
 * `await c.req.json()` let a malformed body escape, which Hono's default
 * handler turns into a 500. That is a caller error, so answer 400.
 *
 * Domain refusals (`DeliveryGuardError` -> 409, `UnreadableRowError` -> 422) are
 * mapped here at the HTTP edge, and Hono's `HTTPException` (`getResponse()`)
 * keeps its response with earlier middleware headers preserved.
 */
export const jsonBodyErrorHandler: ErrorHandler = (err, c) => {
  if (bodyParseErrors.has(err)) {
    return c.json({ error: "invalid_json", message: "Request body is not valid JSON." }, 400);
  }
  if (err instanceof DeliveryGuardError) {
    const res = deliveryGuardErrorResponse(err);
    return c.newResponse(res.body, res);
  }
  if (err instanceof UnreadableRowError) {
    const res = unreadableRowErrorResponse(err);
    return c.newResponse(res.body, res);
  }
  if ("getResponse" in err) {
    const res = (err as { getResponse: () => Response }).getResponse();
    return c.newResponse(res.body, res);
  }
  console.error(err);
  return c.text("Internal Server Error", 500);
};

/**
 * Constructs a Hono route sub-app pre-wired with `jsonBodyErrorHandler` so
 * bare-mounted sub-apps and full app-mounted routes handle domain refusals
 * (`DeliveryGuardError` -> 409, `UnreadableRowError` -> 422), bad JSON bodies,
 * and `HTTPException` identically.
 */
export function createRouteApp(): Hono {
  const app = new Hono();
  app.onError(jsonBodyErrorHandler);
  return app;
}
