// workspaces-dd32: how many process-table scans a host runs at once. Under host load around 150 (stu, 2026-12-12) one `ps` took up to 64 s, and the daemon
// had several running together, two of them the same listing: every caller that wanted the table spawned its own. The gate holds the rule; the adapter
// (node-process-table.ts) supplies the scan. It imports nothing: no clock, no I/O.
//
// The rules, by name:
//   - ONE PER KIND: at most one scan of a kind (a ProcessTableFormat) runs at a time.
//   - FRESH: a caller is only ever answered by a scan that STARTED AFTER it asked. A caller that asks while a scan of its kind is running waits for the
//     next one, never the running one, which may have read the table before the caller's own action (a launch, a kill). So a poll loop sees exactly
//     what it saw before the gate. There is deliberately no time cache: launch and settle polls read the table every 100-250 ms with a bounded
//     number of attempts, and a reuse window would spend those attempts on one stale table.
//   - SHARED: every caller waiting for the next scan of a kind is answered by that one scan (one `ps`, not one per caller).
//   - CAPPED: at most `maxConcurrentScans` scans of any kinds run on the host at once; the rest start in the order they were asked for.
//   - HONEST FAILURE: a failed scan rejects every caller it answers, and nothing is kept: the next ask starts a new scan.

/** The most process-table scans of different kinds that run on one host at once (workspaces-dd32). */
export const MAX_CONCURRENT_PROCESS_TABLE_SCANS = 2;

interface PendingScan {
  readonly kind: string;
  readonly scan: () => Promise<string>;
  readonly answer: Promise<string>;
  readonly resolve: (output: string) => void;
  readonly reject: (err: unknown) => void;
}

export class ProcessTableScanGate {
  private readonly maxConcurrentScans: number;
  /** Kinds with a scan running now. */
  private readonly running: Set<string> = new Set();
  /** The next scan of each kind, not yet started; every caller of that kind who asks before it starts shares it. */
  private readonly next: Map<string, PendingScan> = new Map();
  /** Kinds waiting for a start, in the order they were first asked for. */
  private readonly order: string[] = [];

  constructor(maxConcurrentScans: number = MAX_CONCURRENT_PROCESS_TABLE_SCANS) {
    if (!Number.isInteger(maxConcurrentScans) || maxConcurrentScans < 1) throw new RangeError(`maxConcurrentScans must be a positive integer (got ${String(maxConcurrentScans)})`);
    this.maxConcurrentScans = maxConcurrentScans;
  }

  /** The output of a scan of `kind` that starts after this call: the next one, shared with every caller of `kind` who asks before it starts. */
  read(kind: string, scan: () => Promise<string>): Promise<string> {
    const waiting = this.next.get(kind);
    if (waiting) return waiting.answer;
    let resolve!: (output: string) => void;
    let reject!: (err: unknown) => void;
    const answer: Promise<string> = new Promise((res, rej) => { resolve = res; reject = rej; });
    this.next.set(kind, { kind, scan, answer, resolve, reject });
    this.order.push(kind);
    this.startWhatMay();
    return answer;
  }

  /** Scans running now, of all kinds (diagnostics and tests). */
  runningScans(): number {
    return this.running.size;
  }

  private startWhatMay(): void {
    for (let i = 0; i < this.order.length && this.running.size < this.maxConcurrentScans;) {
      const kind = this.order[i];
      if (kind === undefined) throw new Error("ProcessTableScanGate: missing queued scan kind");
      if (this.running.has(kind)) { i++; continue; }
      this.order.splice(i, 1);
      const pending = this.next.get(kind);
      if (!pending) throw new Error(`ProcessTableScanGate: missing pending scan for kind "${kind}"`);
      this.next.delete(kind);
      this.running.add(kind);
      let started: Promise<string>;
      try { started = pending.scan(); } catch (err) { started = Promise.reject(err instanceof Error ? err : new Error(String(err))); }
      started.then((output) => { pending.resolve(output); }, (err: unknown) => { pending.reject(err); }).finally(() => {
        this.running.delete(kind);
        this.startWhatMay();
      });
    }
  }
}
