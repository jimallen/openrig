// workspaces-q7124: what one ws.listFiles or ws.grep did not cover. The seat's script gets a plain list, and often returns only its
// length, so a list that stopped at a limit or passed something over is reported beside the script's value. Pure.

export type SkipReason = "excluded_directory" | "secret_path" | "symbolic_link" | "unreadable" | "too_large";

/** The limits a listing or a search can stop at. */
export type ReadLimit = "files" | "matches";

/** One listing or search that did not cover everything under its directory. */
export interface IncompleteRead {
  readonly helper: "listFiles" | "grep";
  readonly dir: string;
  /** Entries in the list the script was given. */
  readonly returned: number;
  /** True when it stopped at a limit, so there is more than it returned. */
  readonly truncated: boolean;
  readonly limit?: Partial<Record<ReadLimit, number>>;
  /** How many entries were passed over, by reason. A secret path is counted and never named. */
  readonly skipped?: Partial<Record<SkipReason, number>>;
  /** The first files too large to search. */
  readonly tooLarge?: readonly string[];
}

const MAX_NAMED = 3;

export class ReadCoverage {
  private readonly limits: Partial<Record<ReadLimit, number>> = {};
  private readonly skipped: Partial<Record<SkipReason, number>> = {};
  private readonly tooLarge: string[] = [];

  /** The read stopped at `max` with at least one more to give. */
  stoppedAt(limit: ReadLimit, max: number): void {
    this.limits[limit] = max;
  }

  skip(reason: SkipReason): void {
    this.skipped[reason] = (this.skipped[reason] ?? 0) + 1;
  }

  skipTooLarge(file: string): void {
    this.skip("too_large");
    if (this.tooLarge.length < MAX_NAMED) this.tooLarge.push(file);
  }

  /** The report for the seat, or null when the read covered everything. `shown` turns a file into the path the seat uses. */
  report(helper: IncompleteRead["helper"], dir: string, returned: number, shown: (file: string) => string): IncompleteRead | null {
    const truncated = Object.keys(this.limits).length > 0;
    const passedOver = Object.keys(this.skipped).length > 0;
    if (!truncated && !passedOver) return null;
    return {
      helper,
      dir,
      returned,
      truncated,
      ...(truncated ? { limit: this.limits } : {}),
      ...(passedOver ? { skipped: this.skipped } : {}),
      ...(this.tooLarge.length > 0 ? { tooLarge: this.tooLarge.map(shown) } : {}),
    };
  }
}
