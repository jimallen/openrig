import { FileRetiredEvidence } from "../../src/adapters/retired-target-receipts.js";
import type { HookSeenStore } from "../../src/adapters/hook-seen-store.js";
import { systemClock } from "../../src/adapters/system-clock.js";
import { RetiredReceiptJudge, type RetiredTargetReceipts } from "../../src/domain/seat-messaging/retired-target-receipts.js";
import type { Clock } from "../../src/domain/time-values.js";

/** The retired-target receipt reader as startup composes it, over a test root and clock. */
export function fileRetiredTargetReceipts(hooks: HookSeenStore, piRoot: string, clock: Clock = systemClock): RetiredTargetReceipts {
  return new RetiredReceiptJudge(new FileRetiredEvidence(hooks, piRoot), clock);
}
