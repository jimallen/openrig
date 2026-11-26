import { createMiddleware } from "hono/factory";
import { createNodeFileIo } from "../../src/adapters/node-file-io.js";
import type { FileIo } from "../../src/domain/files/files-ports.js";

/** Puts the Node file ports on the request context, as server.ts does, for tests that build their own small app. */
export const fileIoMiddleware = createMiddleware<{ Variables: { fileIo: FileIo } }>(async (c, next) => {
  c.set("fileIo", createNodeFileIo());
  await next();
});
