import type { HostEnvironment } from "./host-environment.js";
import { UNAVAILABLE_PROCESS_TABLE, type CodexProcessEnvironment, type ProcessTable } from "./process-table.js";
import type { MonotonicClock } from "./monotonic-clock.js";
import type { Clock } from "./time-values.js";
import nodePath from "node:path";

export interface CodexDbFiles {
  listDir(dirPath: string): string[];
  exists(filePath: string): boolean;
}

export interface CodexThreadLogStore {
  files: CodexDbFiles;
  findLoggedThreadIds(dbPath: string, pid: number, minTs: number): string[];
  findRetainedConversationIds(dbPath: string, candidateIds: readonly string[], sources: readonly string[]): string[];
}

/** F1 (B12's completion): may return a plain value (test stubs stay sync) or a Promise — every
 *  caller awaits it, and the DEFAULT is async so the per-PID `ps eww` spawn no longer blocks the
 *  event loop (measured live: 28.9s/15min of burst blocking inside the 8-attempt capture loops). */
export type ResolveHomeDirByPid = (pid: number) => Promise<string | undefined> | string | undefined;

/** The home resolver of a given table: what the composition root hands every consumer that reads a process's HOME. */
export const homeResolverOf = (table: ProcessTable): ResolveHomeDirByPid => (pid) => table.homeOf(pid);

/** workspaces-43k2.68: where a Codex process records its conversations: its own CODEX_HOME, else its HOME's .codex (Codex's own default).
 *  The one rule for every read by process. */
export function codexHomeOfEnvironment(env: CodexProcessEnvironment | undefined): string | undefined {
  return env?.CODEX_HOME ?? (env?.HOME ? nodePath.join(env.HOME, ".codex") : undefined);
}

/** The Codex-home resolver of a given table: the process's own Codex home, from one environment read. */
export const codexHomeResolverOf = (table: ProcessTable) => async (pid: number): Promise<string | undefined> =>
  codexHomeOfEnvironment(await table.codexEnvironmentOf(pid));

/** The honest default of a consumer that is handed no resolver: no home is known. */
export const UNAVAILABLE_HOME_RESOLVER: ResolveHomeDirByPid = homeResolverOf(UNAVAILABLE_PROCESS_TABLE);

export function readCodexThreadIdFromCandidateHomes(
  pid: number,
  candidateHomes: (string | undefined)[],
  host: Pick<HostEnvironment, "accountHomeDir">,
  store: CodexThreadLogStore,
  exists?: (path: string) => boolean,
  codexHome?: string,
): string | undefined {
  if (codexHome) return readCodexThreadIdFromLogs(pid, "", store, exists, undefined, codexHome);
  for (const homeDir of uniqueHomes(candidateHomes, host)) {
    const threadId = readCodexThreadIdFromLogs(pid, homeDir, store, exists);
    if (threadId) return threadId;
  }
  return undefined;
}

/**
 * OPR.0.5.3.10 (addendum) — thread-id resolution WITHOUT the per-call PID-home
 * subprocess. The measured amplifier: 298 `codex_thread_id.resolve_home` spans
 * in the last 500 slow spans (mean 8.24s, max 36.72s) — a `ps eww` per pid,
 * per attempt, per tick, when nearly every codex seat's logs live under the
 * DEFAULT home.
 *
 * Order of costs:
 *   1. DEFAULT home first — a pure file/sqlite read, ZERO subprocess. Hit = done.
 *   2. Bounded PID-keyed cache of previously RESOLVED non-default homes — a
 *      pid's HOME does not change for the life of the process. Hit = file read.
 *   3. Only then the subprocess resolver — and its SUCCESS is cached (bounded,
 *      FIFO eviction). A FAILED resolution is never cached: the next call may
 *      retry (a dying `ps` under load must not poison the pid).
 */
export class CodexThreadIdResolver {
  private readonly opts: {
      /** The host, for the account's home and the process's home the default-home search falls back to. */
      host: Pick<HostEnvironment, "homeDir" | "accountHomeDir">;
      defaultHome?: string;
      /** Explicit provider root (the daemon's own CODEX_HOME). On a miss, only the process's own Codex home is read (given
       *  resolveCodexHomeByPid, 43k2.68); never any other home. */
      codexHome?: string | undefined;
      /** The native `threads.source` values that count as the process's conversation. Default `cli`, a Codex TUI's own threads.
       *  workspaces-kox5: a socket seat's app-server logs its remote TUI's thread under `vscode` (measured, Codex 0.166.0). */
      threadSources?: readonly string[];
      resolveHomeDirByPid?: ResolveHomeDirByPid;
      /** workspaces-43k2.68: the process's own Codex home (codexHomeResolverOf). Given, it is what steps 2-3 probe, and a miss in the
       *  daemon's codexHome is read once more there. */
      resolveCodexHomeByPid?: (pid: number) => Promise<string | undefined> | string | undefined;
      logStore?: CodexThreadLogStore;
      readFromLogs?: (pid: number, homeDir: string) => string | undefined;
      /** Bounded cache size; oldest-inserted evicts first. Default 256. */
      maxCachedPids?: number;
      /** Freshness bound for UNSETTLED cache entries — identity-less
       *  callers, unparseable identities, and probes that started inside
       *  the identity's ambiguous lstart second. Past it the pid re-probes;
       *  this is the finite recovery path for the same-second collision
       *  (W-5.3-1). Settled entries never consult it. Default 60s.
       *  (The former identityHomeTtlMs tier is gone — e91d7a94: ANY
       *  periodic expiry of settled entries synchronizes an unnecessary
       *  probe herd, measured live as resolve_home +20 in 1.5s.) */
      homeTtlMs?: number;
      /** Wall clock for comparing probe start against lstart epoch. */
      clock: Clock;
      /** Monotonic clock for bounding unsettled cache TTL. */
      monotonicClock: MonotonicClock;
    };
  /** Bounded (pid,identity)→home cache of SUCCESSFUL resolutions — INCLUDING
   *  the default home (a stable default-home pid with no thread log must not
   *  re-run `ps eww` every poll). KEYED BY IDENTITY (r2 round-3): a reused
   *  pid carries a different startedAt, so it structurally MISSES the retired
   *  occupant's entry — no read-time mismatch check to get wrong, and a late
   *  stale-probe completion writes only its own key, never clobbering the
   *  newer occupant's.
   *
   *  SETTLED entries never time-expire (e91d7a94 — the expiry-herd fix): a
   *  probe that STARTED strictly after the identity's lstart second closed
   *  observed the FINAL occupant of this (pid, lstart) key — same-pid
   *  same-second reuse is impossible once the second passes, and a live
   *  process's HOME cannot change — so the answer is valid for the key's
   *  lifetime and is removed only by identity mismatch (a new key) or FIFO
   *  size eviction. Probe START time is the predicate, NOT completion time
   *  (orch-lead 22:39Z): a probe started inside the second can observe the
   *  retired occupant and complete after it. UNSETTLED entries — probe
   *  started inside the ambiguous second, unparseable identity, or
   *  identity-less callers — expire after homeTtlMs (r2-B1/W-5.3-1): the
   *  TTL is their staleness bound and the finite recovery path for the
   *  same-second collision. */
  private readonly homeByKey: Map<string, { home: string; at: number; settled: boolean }> = new Map();
  /** In-flight home resolution, keyed by pid+IDENTITY (r2 round-3): a known
   *  identity must never join a probe belonging to a different or
   *  identity-less occupant — under the measured 8-36s probes a pid can be
   *  reused MID-PROBE, and pid-only coalescing handed the new occupant the
   *  retired occupant's answer before the completed-cache check could run.
   *  Same (pid, identity) still coalesces onto ONE subprocess; a failure
   *  rejects all waiters of that key and caches nothing. */
  private readonly inFlightByKey: Map<string, Promise<string | undefined>> = new Map();

  constructor(
    opts: {
      /** The host, for the account's home and the process's home the default-home search falls back to. */
      host: Pick<HostEnvironment, "homeDir" | "accountHomeDir">;
      defaultHome?: string;
      /** Explicit provider root (the daemon's own CODEX_HOME). On a miss, only the process's own Codex home is read (given
       *  resolveCodexHomeByPid, 43k2.68); never any other home. */
      codexHome?: string | undefined;
      /** The native `threads.source` values that count as the process's conversation. Default `cli`, a Codex TUI's own threads.
       *  workspaces-kox5: a socket seat's app-server logs its remote TUI's thread under `vscode` (measured, Codex 0.166.0). */
      threadSources?: readonly string[];
      resolveHomeDirByPid?: ResolveHomeDirByPid;
      /** workspaces-43k2.68: the process's own Codex home (codexHomeResolverOf). */
      resolveCodexHomeByPid?: (pid: number) => Promise<string | undefined> | string | undefined;
      logStore?: CodexThreadLogStore;
      readFromLogs?: (pid: number, homeDir: string) => string | undefined;
      /** Bounded cache size; oldest-inserted evicts first. Default 256. */
      maxCachedPids?: number;
      /** Freshness bound for UNSETTLED cache entries — identity-less
       *  callers, unparseable identities, and probes that started inside
       *  the identity's ambiguous lstart second. Past it the pid re-probes;
       *  this is the finite recovery path for the same-second collision
       *  (W-5.3-1). Settled entries never consult it. Default 60s.
       *  (The former identityHomeTtlMs tier is gone — e91d7a94: ANY
       *  periodic expiry of settled entries synchronizes an unnecessary
       *  probe herd, measured live as resolve_home +20 in 1.5s.) */
      homeTtlMs?: number;
      /** Wall clock for comparing probe start against lstart epoch. */
      clock: Clock;
      /** Monotonic clock for bounding unsettled cache TTL. */
      monotonicClock: MonotonicClock;
    },
  ) {
    this.opts = opts;
  }

  /**
   * Resolve a codex thread id for `pid`. IDENTITY IS REQUIRED (S10 follow-on, r1 owed item 3): the
   * identity's start time gates every log read, so a retired occupant's rows never resolve for a
   * reused pid. The ungated read — the pre-round-4 class S10 eliminated, safe today only by
   * call-graph discipline — is reachable ONLY via resolveUngatedLegacy, so a NEW identity-less
   * call site is a COMPILE error (the review-visible pin; see the codex-thread-id test).
   */
  async resolve(pid: number, identity: string): Promise<string | undefined> {
    return this.resolveInternal(pid, identity);
  }

  /**
   * EXPLICIT ungated escape hatch — reads WITHOUT the identity start-time gate (a reused pid can
   * match a retired occupant's rows). Use ONLY for genuinely identity-less callers (tests, adoption
   * paths that carry no census identity). Every new identity-less read must NAME this method; do
   * not re-open resolve() to an optional identity. By construction its cache entries can never be
   * SETTLED: it delegates with identity=undefined, so minTs is undefined, the settled predicate is
   * false, and every entry it writes stays bounded by homeTtlMs (60s) — see the settled-permanence
   * rule (e91d7a94) on the cache above.
   */
  async resolveUngatedLegacy(pid: number): Promise<string | undefined> {
    return this.resolveInternal(pid, undefined);
  }

  private async resolveInternal(pid: number, identity: string | undefined): Promise<string | undefined> {
    // r2 round-4: the identity's start time gates EVERY log read — a retired
    // occupant's rows predate the current occupant's start and never match.
    const minTs = lstartToMinTs(identity);
    const sources = this.opts.threadSources ?? CLI_THREAD_SOURCES;
    const logStore = this.opts.logStore;
    const atCodexHome = (p: number, codexHome: string): string | undefined =>
      logStore ? readCodexThreadIdFromLogs(p, "", logStore, undefined, minTs, codexHome, sources) : undefined;
    // workspaces-43k2.68: a Codex process records into ITS OWN Codex home (codexHomeOfEnvironment). Given resolveCodexHomeByPid, a miss
    // in the home this resolver tries first is read once more in the process's own home, from the same cached, coalesced probe the
    // HOME path uses; never in any other home.
    const ownHome = this.opts.resolveCodexHomeByPid;
    if (this.opts.codexHome) {
      const configured = atCodexHome(pid, this.opts.codexHome);
      if (configured || !ownHome) return configured;
      return this.probed(pid, identity, minTs, ownHome, this.opts.codexHome, atCodexHome);
    }
    const readFromLogs = this.opts.readFromLogs
      ?? ((p: number, home: string) => logStore
        ? readCodexThreadIdFromLogs(p, home, logStore, undefined, minTs, undefined, sources)
        : undefined);
    const defaultHome = this.opts.defaultHome ?? safeUserHomeDir(this.opts.host) ?? this.opts.host.homeDir();

    if (ownHome) {
      // 1. Default Codex home: no subprocess. 2-3: the process's own Codex home.
      const defaultCodexHome = nodePath.join(defaultHome, ".codex");
      const fromDefault = atCodexHome(pid, defaultCodexHome);
      if (fromDefault) return fromDefault;
      return this.probed(pid, identity, minTs, ownHome, defaultCodexHome, atCodexHome);
    }

    // 1. Default home: no subprocess.
    const fromDefault = readFromLogs(pid, defaultHome);
    if (fromDefault) return fromDefault;
    return this.probed(pid, identity, minTs, this.opts.resolveHomeDirByPid ?? UNAVAILABLE_HOME_RESOLVER, defaultHome, readFromLogs);
  }

  /** Steps 2-3: the probed location of `pid` (a HOME, or a Codex home when resolveCodexHomeByPid is given; one kind per resolver), cached
   *  and coalesced by (pid, identity); `tried` is the location already read, so a probe answering it reads nothing again. */
  private async probed(
    pid: number, identity: string | undefined, minTs: number | undefined,
    probe: (pid: number) => Promise<string | undefined> | string | undefined, tried: string,
    read: (pid: number, location: string) => string | undefined,
  ): Promise<string | undefined> {
    const wallNowMs = () => Date.parse(this.opts.clock.now());
    const monoNowMs = () => this.opts.monotonicClock.nowMs();
    const ttl = this.opts.homeTtlMs ?? 60_000;

    // 2. FRESH cached home for this (pid, identity): no subprocess. A reused
    //    pid carries a new identity and structurally MISSES here (r1's
    //    remedy); identity-less callers get their own TTL-bounded slot. A
    //    cached DEFAULT means the subprocess already answered "default" once
    //    — step 1 covered it.
    const key = `${String(pid)}|${identity ?? ""}`;
    const cached = this.homeByKey.get(key);
    if (cached) {
      if (cached.settled || monoNowMs() - cached.at <= ttl) {
        return cached.home === tried ? undefined : read(pid, cached.home);
      }
      this.homeByKey.delete(key);
    }

    // 3. Subprocess resolution, coalesced by the SAME (pid, identity) key:
    //    only callers holding the same identity share a probe (r2 round-3 —
    //    under the measured 8-36s probes a pid can be reused MID-PROBE, and
    //    pid-only coalescing handed the new occupant the retired occupant's
    //    answer). A completion writes only its own key, so a late stale
    //    probe never clobbers the newer occupant's entry.
    const inFlight = this.inFlightByKey.get(key);
    const homePromise = inFlight ?? (() => {
      // Settledness is decided by the probe's START time (orch-lead 22:39Z):
      // only a probe started strictly AFTER the identity's lstart second
      // closed is guaranteed to observe the final occupant of this key. A
      // deferred probe that started inside the second may describe the
      // retired occupant even if it completes later, so its entry keeps the
      // short TTL. Coalesced waiters inherit the ORIGINAL probe's verdict.
      const settled = minTs !== undefined && wallNowMs() >= (minTs + 1) * 1000;
      const p = Promise.resolve(probe(pid)).then(
        (home) => {
          this.inFlightByKey.delete(key);
          if (home) this.cacheHome(key, home, settled);
          return home;
        },
        (err: unknown) => {
          // Honest failure: nothing cached, next call retries.
          this.inFlightByKey.delete(key);
          throw err;
        },
      );
      this.inFlightByKey.set(key, p);
      return p;
    })();
    const home = await homePromise;
    if (!home || home === tried) return undefined;
    return read(pid, home);
  }

  private cacheHome(key: string, home: string, settled: boolean): void {
    const max = this.opts.maxCachedPids ?? 256;
    if (!this.homeByKey.has(key) && this.homeByKey.size >= max) {
      const oldest = this.homeByKey.keys().next().value;
      if (oldest !== undefined) this.homeByKey.delete(oldest);
    }
    this.homeByKey.set(key, { home, at: this.opts.monotonicClock.nowMs(), settled });
  }
}

// S10 follow-on item 3 — the REVIEW-VISIBLE pin, placed in src/ so the daemon typecheck gate
// (packages/daemon/tsconfig.json excludes "test") ACTUALLY evaluates it. r1 finding 2026-08-23: the
// earlier ts-expect-error directive lived in an untypechecked test file and never fired. resolve()'s identity
// must stay REQUIRED: if anyone re-opens it to an optional identity — reintroducing the pre-round-4
// ungated class — its Parameters gain an optional slot, `ResolveRequiresIdentity` resolves to `never`,
// `true` is no longer assignable, and `tsc --noEmit` on packages/daemon FAILS. resolveUngatedLegacy is
// the ONLY identity-less read path. Acceptance (r1): re-open resolve() to optional identity -> tsc fails.
type AssertTrue<T extends true> = T;
type ResolveRequiresIdentity =
  Parameters<CodexThreadIdResolver["resolve"]> extends [pid: number, identity: string] ? true : false;
export type ResolveRequiresIdentityPin = AssertTrue<ResolveRequiresIdentity>;

function uniqueHomes(candidateHomes: (string | undefined)[], host: Pick<HostEnvironment, "accountHomeDir">): string[] {
  const homes = candidateHomes.filter((home): home is string => Boolean(home));
  const userHome = safeUserHomeDir(host);
  if (userHome) homes.push(userHome);
  return [...new Set(homes)];
}

function safeUserHomeDir(host: Pick<HostEnvironment, "accountHomeDir">): string | undefined {
  try {
    return host.accountHomeDir();
  } catch {
    return undefined;
  }
}

const CLI_THREAD_SOURCES: readonly string[] = ["cli"];

function readCodexThreadIdFromLogs(
  pid: number,
  homeDir: string,
  store: CodexThreadLogStore,
  exists?: (path: string) => boolean,
  minTs?: number,
  codexHome?: string,
  sources: readonly string[] = CLI_THREAD_SOURCES,
): string | undefined {
  const files: CodexDbFiles = exists ? { listDir: (dirPath) => store.files.listDir(dirPath), exists } : store.files;
  const loggedIds: Set<string> = new Set();
  for (const dbPath of resolveCodexDbPaths(homeDir, "logs", files, codexHome)) {
    for (const threadId of store.findLoggedThreadIds(dbPath, pid, minTs ?? 0)) loggedIds.add(threadId);
  }
  if (!loggedIds.size) return undefined;
  // Native title generation logs another thread in the same process. Join only
  // PID-owned IDs to retained CLI conversations; recency cannot identify the TUI.
  const conversations: Set<string> = new Set();
  const candidateIds = [...loggedIds];
  for (const dbPath of resolveCodexDbPaths(homeDir, "state", files, codexHome)) {
    for (const id of store.findRetainedConversationIds(dbPath, candidateIds, sources)) conversations.add(id);
  }
  // Multiple retained conversations in one process need a stronger native signal.
  return conversations.size === 1 ? [...conversations][0] : undefined;
}

/** Parse `ps lstart` ("Sun Aug 23 19:30:00 2026", local time) to epoch
 *  SECONDS. The reader gates STRICTLY (`ts > startTs`, r2 round-6): lstart
 *  carries no subsecond component, so ownership of a row INSIDE the start
 *  second is undecidable — retired A can log at ts == B.startTs in the same
 *  second B reuses the pid. The ambiguous second fails CLOSED (honest
 *  INDETERMINATE; a genuinely-current same-second row resolves one poll
 *  later), rows after it resolve. Unparseable → undefined (the caller falls
 *  back to the ungated read rather than inventing a gate). */
export function lstartToMinTs(identity: string | undefined): number | undefined {
  if (!identity) return undefined;
  const m = /^\w{3}\s+(\w{3})\s+(\d+)\s+(\d{2}:\d{2}:\d{2})\s+(\d{4})$/.exec(identity);
  if (m?.[1] === undefined || m[2] === undefined || m[3] === undefined || m[4] === undefined) return undefined;
  const parsed = Date.parse(`${m[1]} ${m[2]}, ${m[4]} ${m[3]}`);
  if (Number.isNaN(parsed)) return undefined;
  return Math.floor(parsed / 1000);
}

export function resolveCodexDbPaths(homeDir: string, kind: "logs" | "state", files: CodexDbFiles, codexHome?: string): string[] {
  const codexDir = codexHome !== undefined && codexHome.length > 0 ? codexHome : nodePath.join(homeDir, ".codex");
  const discovered: { version: number; path: string }[] = [];

  try {
    for (const entry of files.listDir(codexDir)) {
      const match = new RegExp(`^${kind}_(\\d+)\\.sqlite$`).exec(entry);
      if (!match) continue;
      discovered.push({
        version: Number(match[1]),
        path: nodePath.join(codexDir, entry),
      });
    }
  } catch {
    // Best effort only; fall back to the historical filename below.
  }

  if (discovered.length === 0) {
    discovered.push({ version: kind === "logs" ? 1 : 5, path: nodePath.join(codexDir, kind === "logs" ? "logs_1.sqlite" : "state_5.sqlite") });
  }

  return discovered
    .sort((a, b) => b.version - a.version)
    .map((entry) => entry.path)
    .filter((path, index, paths) => paths.indexOf(path) === index)
    .filter((path) => files.exists(path));
}
