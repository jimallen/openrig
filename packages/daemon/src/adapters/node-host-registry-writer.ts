import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HostRegistryFileWriter } from "../domain/hosts/hosts-registry-writer.js";

export const nodeHostRegistryFileWriter: HostRegistryFileWriter = {
  exists(path: string): boolean {
    return existsSync(path);
  },
  writeAtomically(path: string, content: string): void {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = join(dirname(path), `.hosts.yaml.tmp-${String(process.pid)}`);
    writeFileSync(tmp, content, { mode: 0o600 });
    renameSync(tmp, path);
  },
};
