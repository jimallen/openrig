import { NO_PROTECTED_PATHS, type ProtectedPaths } from "../../src/domain/files/path-safety.js";
import { createMiddleware } from "hono/factory";
import { createNodeFileIo } from "../../src/adapters/node-file-io.js";
import type { FileIo } from "../../src/domain/files/files-ports.js";
import type { MiddlewareHandler } from "hono";

/** Puts the Node file ports on the request context, as server.ts does, for tests that build their own small app. */
export const fileIoMiddleware: MiddlewareHandler<{ Variables: { fileIo: FileIo; protectedPaths: ProtectedPaths } }> = createMiddleware<{ Variables: { fileIo: FileIo; protectedPaths: ProtectedPaths } }>(async (c, next) => {
  c.set("fileIo", createNodeFileIo());
  c.set("protectedPaths", NO_PROTECTED_PATHS);
  await next();
});
