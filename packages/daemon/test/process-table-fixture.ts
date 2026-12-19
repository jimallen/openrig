import { parseMemoryWatchProcessTable } from "../src/adapters/node-process-table.js";
import type { ProcessTableParseResult } from "../src/domain/process-table.js";

/** Feed the existing raw ps fixtures through the production adapter parser. */
export async function memoryWatchResult(read: () => Promise<string>): Promise<ProcessTableParseResult> {
  return parseMemoryWatchProcessTable(await read());
}
