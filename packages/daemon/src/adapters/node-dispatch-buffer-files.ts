import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { DispatchBufferFiles } from "../domain/gateway/dispatch-buffer.js";

export const nodeDispatchBufferFiles: DispatchBufferFiles = {
  read(path) { return existsSync(path) ? readFileSync(path, "utf8") : undefined; },
  write(path, body) {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${String(process.pid)}`;
    writeFileSync(tmp, body, { mode: 0o600 });
    renameSync(tmp, path);
  },
};
