import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { ConnectionAuditLog } from "../domain/gateway/connections-projection.js";
import { presentOrNull } from "./node-file-io.js";

export const nodeConnectionAuditLog: ConnectionAuditLog = {
  open(file) {
    const fd = presentOrNull(() => openSync(file, "r"));
    if (fd === null) return null;
    return {
      tail(limit) {
        const size = fstatSync(fd).size;
        const start = Math.max(0, size - limit);
        const bytes = Buffer.alloc(size - start);
        readSync(fd, bytes, 0, bytes.length, start);
        return { text: bytes.toString("utf8"), truncated: start > 0 };
      },
      close() { closeSync(fd); },
    };
  },
};
