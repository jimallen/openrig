// workspaces-5k4o4, z95ks: the one budget of all proofs about a worktree's ignored files. node-swift-package-checkouts.ts and
// node-tracked-derivation.ts spend it in turn; a limit that is reached keeps the tree.
import { constants, promises as fs } from "node:fs";
import type { MonotonicClock } from "../domain/monotonic-clock.js";
import { nodeMonotonicClock } from "./node-monotonic-clock.js";
import type { GitResult } from "./node-worktree-removal-facts.js";

/** Runs the CLI; a call still running after timeoutMs is ended and reported as timedOut. */
export type RunGit = (args: string[], cwd: string, timeoutMs: number) => Promise<GitResult>;

/** What one tree's proof may cost. */
export interface DerivationLimits {
  /** Secret-looking files to check. */
  readonly files: number;
  /** Bytes read, over all of them. */
  readonly bytes: number;
  /** One file's size; a larger one is not read, and keeps the tree by itself. */
  readonly fileBytes: number;
  /** Time for all of it, CLI calls included. */
  readonly ms: number;
}

export interface DerivationOptions extends Partial<DerivationLimits> {
  readonly clock?: MonotonicClock;
}

const MIB = 1024 * 1024;
export const DERIVATION_LIMITS: DerivationLimits = { files: 1_000, bytes: 256 * MIB, fileBytes: 64 * MIB, ms: 20_000 };

/** The budget of one tree's proof ran out. The caller reports it, and the tree is kept. */
class DerivationStopped extends Error {
  constructor(subject: string, why: string) {
    super(subject + " not checked: " + why);
  }
}

/** One tree's budget: every read and every CLI call goes through it, and it throws when a limit is passed. */
export class DerivationWork {
  private readonly limits: DerivationLimits;
  private readonly clock: MonotonicClock;
  private readonly deadline: number;
  private readonly runGit: RunGit;
  private subject = "ignored files";
  private bytes = 0;

  constructor(runGit: RunGit, options: DerivationOptions = {}) {
    const { clock, ...limits } = options;
    this.limits = { ...DERIVATION_LIMITS, ...limits };
    this.clock = clock ?? nodeMonotonicClock;
    this.runGit = runGit;
    this.deadline = this.clock.nowMs() + this.limits.ms;
  }

  /** Start the next proof on what is left. The subject names it in the reason a caller reports. */
  begin(subject: string, files = 0): void {
    this.subject = subject;
    if (files > this.limits.files) throw new DerivationStopped(subject, "more than " + String(this.limits.files) + " files");
  }

  private overTime(): DerivationStopped {
    return new DerivationStopped(this.subject, "over " + String(this.limits.ms) + " ms");
  }

  private msLeft(): number {
    const left = this.deadline - this.clock.nowMs();
    if (left <= 0) throw this.overTime();
    return Math.ceil(left);
  }

  async git(args: string[], cwd: string): Promise<GitResult> {
    const result = await this.runGit(args, cwd, this.msLeft());
    if (result.timedOut === true) throw this.overTime();
    return result;
  }

  /** A regular file's bytes, never through a link; null when it is anything else, too large, or cannot be read. */
  async read(file: string): Promise<Buffer | null> {
    const signal = AbortSignal.timeout(this.msLeft());
    try {
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > this.limits.fileBytes) return null;
        this.bytes += stat.size;
        if (this.bytes > this.limits.bytes) throw new DerivationStopped(this.subject, "more than " + String(this.limits.bytes) + " bytes");
        return await handle.readFile({ signal });
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error instanceof DerivationStopped) throw error;
      if (signal.aborted) throw this.overTime();
      return null;
    }
  }
}
