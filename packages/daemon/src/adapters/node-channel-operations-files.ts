import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ChannelOperationLedger } from "../domain/gateway/channel-operations.js";

export const nodeChannelOperationsLedger: ChannelOperationLedger = {
  appendLine(file: string, line: string): void {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, line, { mode: 0o600 });
  },
};
