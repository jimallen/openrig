// workspaces-pocg.9 U6b: in-memory Pi and pda usage ledgers for the domain tests of the cost view. They answer the read questions from a description,
// run no SQL, and record every question asked. The write side is not modelled: no domain code writes through these ports in these rows.
import type { PdaUsage, PdaUsageEntry } from "../../src/domain/pda-usage-ledger.js";
import type { PiOpenRouterRequest, PiUsage, PiUsageEntry } from "../../src/domain/pi-usage-ledger.js";

export interface FakePi {
  entries?: PiUsageEntry[];
  /** Pi sessions that have an OpenRouter charge outcome recorded. */
  chargedSessions?: string[];
  requests?: PiOpenRouterRequest[];
  /** Latest sessions in answer order; defaults to each seat's session of its newest first entry. */
  latest?: Array<{ seatSession: string; piSessionId: string }>;
}

export function fakePiUsage(fake: FakePi): PiUsage & { asked: string[] } {
  const asked: string[] = [];
  const entries = fake.entries ?? [];
  const never = (what: string) => () => { throw new Error(`the fake Pi ledger does not model ${what}`); };
  return {
    asked,
    holdsEntries: () => true,
    holdsCharges: () => true,
    record: never("record"), recordCharges: never("recordCharges"), chargedEntryIds: never("chargedEntryIds"),
    latestSessions: (seat) => {
      asked.push(`latestSessions ${seat ?? "*"}`);
      const all = fake.latest ?? [...new Map(entries.map((e) => [e.seatSession, { seatSession: e.seatSession, piSessionId: e.piSessionId }])).values()];
      return all.filter((s) => !seat || s.seatSession === seat);
    },
    sessionEntries: (seat, session) => { asked.push(`sessionEntries ${seat} ${session}`); return entries.filter((e) => e.seatSession === seat && e.piSessionId === session); },
    hasChargeOutcome: (session) => { asked.push(`hasChargeOutcome ${session}`); return (fake.chargedSessions ?? []).includes(session); },
    openRouterRequests: (seat, session) => { asked.push(`openRouterRequests ${seat} ${session}`); return fake.requests ?? []; },
  };
}

export function fakePdaUsage(fake: { entries?: PdaUsageEntry[] }): PdaUsage & { asked: string[] } {
  const asked: string[] = [];
  const entries = fake.entries ?? [];
  return {
    asked,
    holdsEntries: () => true,
    record: () => { throw new Error("the fake pda ledger does not model record"); },
    latestConversations: (seat) => {
      asked.push(`latestConversations ${seat ?? "*"}`);
      return [...new Map(entries.map((e) => [e.seatSession, { seatSession: e.seatSession, conversationId: e.conversationId }])).values()].filter((s) => !seat || s.seatSession === seat);
    },
    conversationEntries: (seat, conversation) => { asked.push(`conversationEntries ${seat} ${conversation}`); return entries.filter((e) => e.seatSession === seat && e.conversationId === conversation); },
  };
}

export const noPi = (): PiUsage & { asked: string[] } => fakePiUsage({});
export const noPda = (): PdaUsage & { asked: string[] } => fakePdaUsage({});
