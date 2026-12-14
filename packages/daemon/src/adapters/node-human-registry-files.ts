import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { HumanRegistryFiles } from "../domain/gateway/human-registry.js";

export const nodeHumanRegistryFiles: HumanRegistryFiles = {
  exists: existsSync,
  list: readdirSync,
  read: (path) => readFileSync(path, "utf8"),
  writeAtomic(path, body) {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${String(process.pid)}`;
    writeFileSync(tmp, body, { mode: 0o600 });
    renameSync(tmp, path);
  },
  mkdir: (path) => { mkdirSync(path, { recursive: true }); },
  rename: renameSync,
};
