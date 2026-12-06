import { existsSync, readFileSync } from "node:fs";
import type { ExistsFn, ReadFileFn } from "../domain/agent-starter-resolver.js";

/** Production filesystem adapter for AgentStarterResolver. */
export const nodeAgentStarterFiles: { exists: ExistsFn; readFile: ReadFileFn } = {
  exists: (p) => existsSync(p),
  readFile: (p) => readFileSync(p, "utf-8"),
};
