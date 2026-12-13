import type { ProcessRow } from "./model-divergence/ports.js";
import { UNAVAILABLE_PROCESS_TABLE, type ProcessTable } from "./process-table.js";

export interface ProcessCensusOpts {
  /** The underlying enumeration (default: the shared `ps -Ao` lister). */
  list?: () => Promise<ProcessRow[]>;
  /** Reuse window for a successful census. Default 2000ms. */
  freshnessMs?: number;
  /** Injectable clock (tests). */
  now?: () => number;
}

export class ProcessCensus {
  private readonly listFn: () => Promise<ProcessRow[]>;
  private readonly freshnessMs: number;
  private readonly now: () => number;
  private inFlight: Promise<ProcessRow[]> | null = null;
  private lastRows: ProcessRow[] | null = null;
  private lastAt = -Infinity;

  constructor(opts: ProcessCensusOpts = {}) {
    this.listFn = opts.list ?? censusListerOf(UNAVAILABLE_PROCESS_TABLE);
    this.freshnessMs = opts.freshnessMs ?? 2_000;
    this.now = opts.now ?? Date.now;
  }

  async list(): Promise<ProcessRow[]> {
    if (this.lastRows && this.now() - this.lastAt <= this.freshnessMs) {
      return this.lastRows;
    }
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.listFn().then(
      (rows) => {
        this.lastRows = rows;
        this.lastAt = this.now();
        this.inFlight = null;
        return rows;
      },
      (err: unknown) => {
        // Honest failure: nothing cached, next call retries.
        this.inFlight = null;
        throw err;
      },
    );
    return this.inFlight;
  }

  /** A CYCLE-SCOPED lister: at most one census underneath for the closure's
   *  lifetime, lazily fetched (a cycle with nothing to read spawns nothing).
   *  This is the "at most one per poll/tick" guarantee (mini-reqs 1-2) —
   *  stronger than the freshness window, which a slow cycle could outlive. */
  cycleLister(): () => Promise<ProcessRow[]> {
    let cycle: Promise<ProcessRow[]> | null = null;
    return () => (cycle ??= this.list());
  }
}

/** The census's lister of a given table. r2-B2: the STRICT lister: a failed `ps` must REJECT here so the census's honest-failure path is reachable in production (the lenient
 *  variant's [] would have been cached as an empty SUCCESS for the freshness window). The default (no table handed) is the unavailable one: it rejects. */
export const censusListerOf = (table: ProcessTable) => async (): Promise<ProcessRow[]> => {
  const { defaultListProcessesStrict } = await import("./resume-metadata-refresher.js");
  return defaultListProcessesStrict(table);
};
