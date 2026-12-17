// Available channel history, including broadcast replies. A seen event is not scanned coverage.
import path from "node:path";
import type { MonotonicClock } from "../../monotonic-clock.js";
import type { Clock } from "../../time-values.js";
import { callWebApi, type SlackTransport } from "./slack-api.js";
import { ingestDecision, type InboundRouter, type SlackEvent } from "./inbound.js";
import { type ChannelCoverageStore, slackMicros, slackTimestamp, type ChannelCoverage } from "./state-store.js";

interface RecoveryOptions {
  channel: string | null;
  token: string | null;
  stateDir: string;
  router: InboundRouter;
  /** HTTP to Slack (o9o.183: required; the domain holds no default; production wires src/adapters/slack-http-transport.ts). */
  transport: SlackTransport;
  store: ChannelCoverageStore;
  clock: Clock;
  monotonicClock: MonotonicClock;
}

/** Channel recovery as reported: its state and reason, the channel's scanned coverage, this process's counts, and the stated limits. */
export interface ChannelRecoveryStatus {
  state: string; reason: string | undefined; channel: string | null; lastScanAt: string | undefined; coverage: ChannelCoverage | null;
  acceptedThisProcess: number; deadLetteredThisProcess: number; limits: string[];
}

/** One owner across socket generations. Stop fences admission and checkpoint writes;
 * already admitted I/O remains owned until it settles (no timeout/unlock race). */
export class ChannelRecovery {
  private readonly opts: RecoveryOptions;
  private readonly store: ChannelCoverageStore;
  private readonly clock: Clock;
  private readonly monotonicClock: MonotonicClock;
  private coverage?: ChannelCoverage;
  private pass: Promise<void> | undefined;
  private stopped = false;
  private state = "not-started";
  private reason: string | undefined;
  private lastScanAt: string | undefined;
  private accepted = 0;
  private deadLettered = 0;

  constructor(opts: RecoveryOptions) {
    this.opts = opts;
    this.clock = opts.clock;
    this.monotonicClock = opts.monotonicClock;
    this.store = opts.store;
  }

  private nowMs(): number {
    return Date.parse(this.clock.now());
  }

  initialize(): void {
    if (!this.opts.channel) { this.state = "unavailable"; this.reason = "channel-not-configured"; return; }
    try {
      this.coverage = this.store.initialize(this.opts.channel, slackTimestamp(BigInt(this.nowMs()) * 1000n),
        path.join(this.opts.stateDir, "slack-inbound-seen.jsonl"), path.join(this.opts.stateDir, "slack-inbound-receipts.jsonl"));
      this.state = this.opts.token ? "pending" : "unavailable";
      this.reason = this.opts.token ? undefined : "bot-token-unresolved";
    } catch { this.state = "unavailable"; this.reason = "checkpoint-unreadable-or-unwritable"; }
  }

  status(): ChannelRecoveryStatus {
    return { state: this.state, reason: this.reason, channel: this.opts.channel, lastScanAt: this.lastScanAt,
      coverage: this.coverage ? structuredClone(this.coverage) : null,
      acceptedThisProcess: this.accepted, deadLetteredThisProcess: this.deadLettered,
      limits: ["older history unknown", "counts reset on connector rewire/restart", "configured-channel history, including broadcast replies; non-broadcast thread recovery deferred",
        ...(this.coverage?.historyLimited ? ["Slack plan limit excludes older history; only available messages were scanned"] : []),
        "coverage means scanned available history; dead letters are custody, not delivery",
        "five-second settle margin; larger clock skew or history visibility lag remains unverified",
        "four pages / 100 entries / 15 seconds admission per pass; no global chronological ordering"] };
  }

  stop(): void { this.stopped = true; this.state = "stopped"; }

  run(): Promise<void> {
    if (this.pass) return this.pass;
    if (this.stopped || !this.coverage || !this.opts.token || !this.opts.channel) return Promise.resolve();
    const { coverage } = this;
    const { token, channel } = this.opts;
    const pass = this.scan(coverage, token, channel).catch(() => {
      if (!this.stopped) { this.state = "incomplete"; this.reason = "storage-or-routing-failed"; }
    });
    this.pass = pass;
    void pass.finally(() => { if (this.pass === pass) this.pass = undefined; });
    return pass;
  }

  private save(channel: string, next: ChannelCoverage): void {
    if (this.stopped) return;
    this.store.save(channel, next);
    this.coverage = next; // publish only after the atomic write succeeds
  }

  private async scan(initialCoverage: ChannelCoverage, token: string, channel: string): Promise<void> {
    let coverage = initialCoverage;
    if (coverage.nextRetryAt && coverage.nextRetryAt > this.nowMs()) { this.state = "backoff"; return; }
    const deadline = this.monotonicClock.nowMs() + 15_000;
    this.lastScanAt = this.clock.now();
    this.state = "scanning"; this.reason = undefined;
    if (!coverage.pending) {
      // Leave recent posts for the next interval so ordinary visibility lag/clock skew
      // does not mark their timestamps covered before history can expose them.
      const upper = slackTimestamp(BigInt(Math.max(0, this.nowMs() - 5000)) * 1000n);
      const upperMicros = slackMicros(upper);
      const coveredMicros = slackMicros(coverage.coveredThrough);
      if (upperMicros === null || coveredMicros === null) {
        this.state = "incomplete"; this.reason = "invalid-coverage-timestamp"; return;
      }
      if (upperMicros <= coveredMicros) { this.state = "pending"; return; }
      coverage = { ...coverage, nextRetryAt: undefined, pending: { upper, nextLatest: upper } };
      this.save(channel, coverage);
    }
    let entries = 0;
    for (let pages = 0; pages < 4 && !this.isStopped() && this.monotonicClock.nowMs() < deadline; pages++) {
      const c = { ...coverage };
      const pending = c.pending;
      if (!pending) return;
      const lower = slackMicros(c.coveredThrough);
      const latest = slackMicros(pending.nextLatest);
      if (lower === null || latest === null) {
        this.state = "incomplete"; this.reason = "invalid-coverage-timestamp"; return;
      }
      const r = await callWebApi("conversations.history", token, {
        channel, oldest: slackTimestamp(lower > 0n ? lower - 1n : 0n),
        latest: pending.nextLatest, inclusive: false, limit: Math.min(25, 100 - entries),
      }, this.opts.transport, Math.min(5000, deadline - this.monotonicClock.nowMs()));
      if (this.isStopped()) return;
      if (!r.ok) {
        const known = ["missing_scope", "not_in_channel", "channel_not_found", "invalid_auth", "token_revoked"];
        this.reason = r.status === 429 ? "rate-limited" : known.includes(r.error ?? "") ? r.error : "history-api-unavailable";
        const retrySeconds = r.retryAfterSeconds ?? (r.status === 0 || r.status >= 500 ? 5 : 300);
        coverage = { ...c, nextRetryAt: this.nowMs() + retrySeconds * 1000 };
        this.save(channel, coverage);
        this.state = "backoff"; return;
      }
      const messages = r.json["messages"];
      const cursor = (r.json["response_metadata"] as { next_cursor?: unknown } | undefined)?.next_cursor;
      type HistoryMessage = SlackEvent & { ts: string };
      const isValidHistoryMessage = (m: unknown): m is HistoryMessage => {
        if (!m || typeof m !== "object" || Array.isArray(m)) return false;
        const ts = (m as Record<string, unknown>)["ts"];
        const micros = slackMicros(ts);
        return typeof ts === "string" && micros !== null && micros >= lower && micros < latest;
      };
      if (!Array.isArray(messages) || (r.json["has_more"] !== undefined && typeof r.json["has_more"] !== "boolean") ||
          (r.json["has_more"] === undefined && cursor === undefined) ||
          (cursor !== undefined && typeof cursor !== "string") || messages.length > 25 ||
          !(messages as unknown[]).every(isValidHistoryMessage)) {
        this.state = "incomplete"; this.reason = "invalid-history-page"; return;
      }
      const ordered = (messages as unknown[])
        .filter(isValidHistoryMessage)
        .flatMap((message) => {
          const micros = slackMicros(message.ts);
          return micros === null ? [] : [{ message, micros }];
        })
        .sort((a, b) => (a.micros < b.micros ? -1 : 1));
      const more = r.json["has_more"] === true || (typeof cursor === "string" && cursor.length > 0);
      const oldestInPage = ordered[0];
      if (more && (!oldestInPage || oldestInPage.micros <= lower)) {
        this.state = "incomplete"; this.reason = "history-page-no-progress"; return;
      }
      // The page is valid; the flag describes unreachable older history. Retain that
      // qualification with the next durable page boundary rather than stalling forever.
      if (r.json["is_limited"] === true) c.historyLimited = true;
      for (const { message } of ordered) {
        if (this.isStopped()) return;
        if (this.monotonicClock.nowMs() >= deadline || entries >= 100) { this.state = "incomplete"; this.reason = "pass-budget"; return; }
        entries++;
        const ev: SlackEvent = { ...message, channel, recoveredAfterGap: true };
        // Broadcast replies are channel history too; preserve their thread routing.
        if (ev.thread_ts && ev.thread_ts !== ev.ts && ev.subtype !== "thread_broadcast") continue;
        if (!ingestDecision(ev).ingest) continue;
        const landed = await this.opts.router.route(ev, 0, () => !this.isStopped());
        if (this.isStopped()) return;
        if (landed.reason === "inflight" || landed.reason === "inactive") {
          this.state = "incomplete"; this.reason = "landing-in-progress"; return;
        }
        if (landed.disposition === "accepted") this.accepted++;
        if (landed.disposition === "dead-lettered") this.deadLettered++;
      }
      if (!more || !oldestInPage) {
        coverage = { ...c, coveredThrough: pending.upper, pending: undefined, nextRetryAt: undefined };
        this.save(channel, coverage);
        this.state = "scanned"; return;
      }
      coverage = { ...c, pending: { upper: pending.upper, nextLatest: oldestInPage.message.ts }, nextRetryAt: undefined };
      this.save(channel, coverage);
      if (entries >= 100) break;
    }
    if (!this.isStopped()) { this.state = "incomplete"; this.reason = "pass-budget"; }
  }

  private isStopped(): boolean {
    return this.stopped;
  }
}
