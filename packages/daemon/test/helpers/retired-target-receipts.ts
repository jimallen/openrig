import { FileRetiredTargetReceipts } from "../../src/adapters/retired-target-receipts.js";
import type { HookSeenStore } from "../../src/adapters/hook-seen-store.js";
import type { RetiredTargetReceipts } from "../../src/domain/seat-messaging/retired-target-receipts.js";

/** The retired-target receipt reader as startup composes it, over a test root and clock. */
export function fileRetiredTargetReceipts(hooks: HookSeenStore, piRoot: string, now: () => number): RetiredTargetReceipts {
  return new FileRetiredTargetReceipts(hooks, piRoot, now);
}
