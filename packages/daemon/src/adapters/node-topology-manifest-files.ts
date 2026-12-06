import { existsSync, readFileSync } from "node:fs";
import type { TopologyManifestFiles } from "../domain/topology/topology-manifest.js";

export const nodeTopologyManifestFiles: TopologyManifestFiles = {
  exists(filePath: string): boolean {
    return existsSync(filePath);
  },
  readUtf8(filePath: string): string {
    return readFileSync(filePath, "utf-8");
  },
};
