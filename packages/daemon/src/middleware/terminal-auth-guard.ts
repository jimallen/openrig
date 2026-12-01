import type { MiddlewareHandler } from "hono";
import { authBearerTokenMiddleware } from "./auth-bearer-token.js";

/** Requires the terminal bearer beyond loopback; loopback requests pass. Shared by routes that act on a seat or the app. */
export function terminalAuthGuard(): MiddlewareHandler {
  return async (c, next) => {
    const token = (c.get("terminalBearerToken" as never) as string | null | undefined) ?? null;
    const mw = authBearerTokenMiddleware({ expectedToken: token , credential: "terminal" });
    return mw(c, next);
  };
}
