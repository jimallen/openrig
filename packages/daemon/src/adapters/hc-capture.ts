import { StringDecoder } from "node:string_decoder";
import type { MonotonicClock } from "../domain/monotonic-clock.js";
import type { Clock } from "../domain/time-values.js";
import { HcAttach, type HcAttachOpener, type HcAttachment } from "./hc-attach.js";
import { HcClient, HcError, HcUnavailableError } from "./hc-client.js";
import { hcTerminalRef, isAbsentFailure, isHcFailure } from "./hc-identity.js";
import { ModeTracker, fullScreenHistoryReadIsUnsafe, type TerminalModes } from "./hc-modes.js";
import type { PaneCapture } from "./tmux.js";

export type { PaneCapture };

/** What `terminal.read` answers: the screen plus `lines` of history above it, as plain text. */
interface ReadResult { text: string; complete: boolean; how: string; why?: string | null }

/** Reads in flight at once in a batched capture. There is no batched call in hc, so this bounds connections, where the tmux
 *  adapter's CAPTURE_BATCH bounds one chained command. */
export const HC_CAPTURE_BATCH = 24;

/** More history than any terminal keeps (about 570,000 cells: 6,300 rows at 90 columns, 14,000 at 40; spike 3). */
const WHOLE_HISTORY = 10_000_000;

/**
 * Where a terminal's private modes come from, for deciding whether a read with history is safe (`fullScreenHistoryReadIsUnsafe`).
 * Null means unknown, and unknown reads as unsafe. It may throw only for a bug, never for an hc failure.
 */
export interface ModeSource {
  modesOf(terminal: string): Promise<TerminalModes | null>;
}

export interface PaintTiming { settleMs: number; maxMs: number; firstMs: number }
const DEFAULT_PAINT: PaintTiming = { settleMs: 40, maxMs: 400, firstMs: 1_500 };
/** An observer attach asks for a size and is given the terminal's own (spike 3), so the ask is nominal. */
const OBSERVER_ASK = { cols: 80, rows: 24 } as const;

/** Only line-oriented paints with a complete, unmodified composer row can prove faint text. */
function safeComposerPaint(paint: string): string | null {
  if (paint.includes("\ufffd")) return null;
  const rows = paint.split("\r\n");
  if (rows.length < 2) return null;
  const esc = String.fromCharCode(27);
  const bel = String.fromCharCode(7);
  const sgr = new RegExp(`${esc}\\[[0-9;:]*m`, "g");
  const control = new RegExp(`${esc}\\[[0-9;:?>=]*[ -/]*[@-~]|${esc}\\][^${bel}${esc}]*(?:${bel}|${esc}\\\\)|${esc}[ -/][0-~]|${esc}.`, "g");
  const suffixStyle = new RegExp(`^${esc}\\[(?:[0-9;:]*m|>[0-9;]*m|=[0-9;]*u)$`);
  const suffixCharset = new RegExp(`^${esc}[()][0-~]$`);
  const suffixOsc = new RegExp(`^${esc}\\][^${bel}${esc}]*(?:${bel}|${esc}\\\\)$`);
  // Win32 input mode off: a live seat's paint ends with it (hc 0.1.23, Claude 2.1.357). It sets how keys are encoded and draws nothing.
  // Only this one mode, alone and off, was measured there; any other private mode still proves nothing (workspaces-i29ry).
  const suffixKeyInput = `${esc}[?9001l`;
  const suffixCursor = new RegExp(`^${esc}\\[[0-9;]*[ABCDEFGHf\x60ade]$`);
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row === undefined) throw new Error("row index out of bounds");
    const text = row.replace(sgr, "");
    if (/^\s*[❯›]/.test(row.replace(control, ""))) {
      let hasControl = false;
      for (let j = 0; j < text.length; j++) {
        const code = text.charCodeAt(j);
        if (code < 32 || code === 127) { hasControl = true; break; }
      }
      if (i === rows.length - 1 || hasControl) return null;
      // Only known harmless metadata and cursor positioning are understood here.
      // After a cursor move, even a space may overwrite the composer.
      const suffix = rows.slice(i + 1).join("\r\n");
      let moved = false;
      let offset = 0;
      const safeText = (part: string): boolean => {
        for (let j = 0; j < part.length; j++) {
          const code = part.charCodeAt(j);
          if (code === 10 || code === 13) continue;
          if (moved || code < 32 || code === 127) return false;
        }
        return true;
      };
      for (const match of suffix.matchAll(control)) {
        if (!safeText(suffix.slice(offset, match.index))) return null;
        const seq = match[0];
        if (suffixCursor.test(seq)) moved = true;
        else if (!suffixStyle.test(seq) && !suffixCharset.test(seq) && !suffixOsc.test(seq) && seq !== suffixKeyInput) return null;
        offset = match.index + seq.length;
      }
      if (!safeText(suffix.slice(offset))) return null;
      return paint;
    }
  }
  return null;
}

/** A bounded, read-only observer paint; partial or continuously changing streams prove nothing. */
export class ObserverStyledPaint {
  private readonly opener: HcAttachOpener;
  private readonly timing: PaintTiming;
  constructor(opener: HcAttachOpener, timing: PaintTiming = DEFAULT_PAINT) {
    this.opener = opener;
    this.timing = timing;
  }

  async read(terminal: string): Promise<string | null> {
    const decoder = new StringDecoder("utf8");
    let paint = "";
    let size = 0;
    let quiet: NodeJS.Timeout | null = null;
    let max: NodeJS.Timeout | null = null;
    let accepting = true;
    const pendingSettlement = (): void => undefined;
    let finish: (ok: boolean) => void = pendingSettlement;
    const settled: Promise<boolean> = new Promise((resolve) => { finish = resolve; });
    const first = setTimeout(() => { finish(false); }, this.timing.firstMs);
    const clear = (): void => { for (const timer of [first, quiet, max]) if (timer) clearTimeout(timer); };
    const onData = (bytes: Buffer): void => {
      if (!accepting) return;
      size += bytes.length;
      if (size > 1_000_000) { finish(false); return; }
      paint += decoder.write(bytes);
      if (max === null) { clearTimeout(first); max = setTimeout(() => { finish(false); }, this.timing.maxMs); }
      if (quiet) clearTimeout(quiet);
      quiet = setTimeout(() => { finish(true); }, this.timing.settleMs);
    };
    const opening = Promise.resolve().then(() => this.opener.open({ terminal, ...OBSERVER_ASK, observe: true }, { onData, onEnd: () => { finish(false); } }));
    const attachment = await Promise.race([opening.catch(() => null), settled.then(() => null)]);
    if (attachment === null) {
      accepting = false;
      clear();
      void opening.then((late) => late.detach(200)).catch(() => undefined);
      return null;
    }
    try {
      const ok = await settled;
      paint += decoder.end();
      return ok ? safeComposerPaint(paint) : null;
    } finally {
      accepting = false;
      clear();
      await attachment.detach(200);
    }
  }
}

/**
 * The modes as an observer's first paint states them: the paint opens with a soft reset and then sets the program's own modes
 * (spike 3, w14). An observer never types and never resizes, so the probe cannot disturb the program. A finished terminal has no
 * program to scroll, so its history is safe to read. A terminal that is not there, a core that cannot be reached, a refusal and a
 * paint that does not come are all unknown.
 */
export class ObserverModeProbe implements ModeSource {
  private readonly opener: HcAttachOpener;
  private readonly paint: PaintTiming;
  constructor(opener: HcAttachOpener, paint: PaintTiming = DEFAULT_PAINT) {
    this.opener = opener;
    this.paint = paint;
  }

  async modesOf(terminal: string): Promise<TerminalModes | null> {
    const tracker = new ModeTracker();
    let seen = false;
    const pendingRelease = (): void => undefined;
    let release: (seen: boolean) => void = pendingRelease;
    const settled: Promise<boolean> = new Promise((resolve) => { release = resolve; });
    let quiet: NodeJS.Timeout | null = null;
    let max: NodeJS.Timeout | null = null;
    const first = setTimeout(() => { release(false); }, this.paint.firstMs);
    const stop = (): void => { for (const timer of [first, quiet, max]) if (timer) clearTimeout(timer); release(seen); };
    const onData = (bytes: Buffer): void => {
      tracker.feed(bytes);
      if (!seen) {
        seen = true;
        clearTimeout(first);
        max = setTimeout(() => { release(true); }, this.paint.maxMs);
      }
      if (quiet) clearTimeout(quiet);
      quiet = setTimeout(() => { release(true); }, this.paint.settleMs);
    };
    let attachment: HcAttachment;
    try {
      attachment = await this.opener.open({ terminal, ...OBSERVER_ASK, observe: true }, { onData, onEnd: stop });
    } catch (err) {
      stop();
      if (err instanceof HcError && err.kind === "finished") return { altScreen: false, mouse: false };
      if (isHcFailure(err)) return null;
      throw err;
    }
    try {
      return (await settled) ? tracker.modes() : null;
    } finally {
      stop();
      await attachment.detach(200);
    }
  }
}

/** How long a verdict is believed. A safe one is short: a seat can start a full-screen app at any moment, and a stale "safe" is the
 *  only way a wheel event gets through. An unsafe one is long: believing it too long costs history, not a scrolled app. */
export interface ModeTtl { safeMs: number; unsafeMs: number; unknownMs: number }
export const DEFAULT_MODE_TTL: ModeTtl = { safeMs: 5_000, unsafeMs: 60_000, unknownMs: 2_000 };

/**
 * Pane text from `terminal.read`, behind the capture methods of the tmux adapter it replaces.
 *
 * What differs from `tmux capture-pane`, measured on hc 0.1.15 (hc-capture.real.test.ts):
 * - Text is plain. A request for escapes uses a bounded observer paint and returns null unless the composer row is safe to
 *   interpret; plain text is never passed off as styled. An unavailable paint leaves the draft verdict standing.
 * - A soft-wrapped line comes back as one line, as `-J` gives; there is no unjoined form.
 * - A line's trailing spaces are dropped (`-J` keeps them), and trailing blank rows of the screen are dropped.
 * - The screen is the terminal's, 200x120 unless a viewer sets another size, so `lines` of history above it make up to
 *   `lines` + 120 rows.
 * - `lines` counts history above the screen, as tmux's `-S -N` does.
 * - A full-screen app has no history to read: `complete` is false and only the screen comes back. A finished terminal keeps 1,000 history rows.
 *
 * History is read only where it is safe. `terminal.read` with `lines` above 0 on an idle full-screen app that reports the mouse
 * injects wheel events into the app to scroll it (w14: 13 per read; 600 to 4,700 per read, each taking 10 s, when the screen changes
 * every second). The transcript rotation reads 1,000 lines of every seat every 2 to 6 s, and about 49 scrape sites read 20 to 80 lines, so a
 * live seat would be scrolled constantly. So before a read with history, the terminal's modes are looked up (`ModeSource`):
 * - on an alternate screen or with mouse reporting on, or when the modes are unknown, the read asks for the screen only (`lines: 0`);
 *   `capturePaneHistory`, which is meaningless without history, answers null without reading;
 * - the verdict is cached per terminal (`ModeTtl`), so a poll costs a probe at most once per TTL and not once per read, and probes of
 *   one terminal in flight are shared; a read answered `stitched` (hc scrolled the app to read it) marks the terminal unsafe at once.
 * What a caller gets instead is the screen: what the app shows now. What it loses is the rows above the screen, which an alternate-screen
 * app does not keep anyway (`complete` is false) and a mouse-reporting inline app does. Whoever needs more than the screen reads the
 * runtime's own files (Claude, Codex and Pi write their sessions) or the attach stream (HcViewer, every byte).
 */
export interface HcCaptureOptions {
  monotonicClock: MonotonicClock;
  modes?: ModeSource;
  ttl?: ModeTtl;
  paintOpener?: HcAttachOpener;
  paintTiming?: PaintTiming;
}

export class HcCapture {
  private readonly client: HcClient;
  private readonly modes: ModeSource;
  private readonly styledPaint: ObserverStyledPaint;
  private readonly ttl: ModeTtl;
  private readonly monotonicClock: MonotonicClock;
  private readonly verdicts: Map<string, { unsafe: boolean; until: number }> = new Map();
  private readonly probing: Map<string, Promise<boolean>> = new Map();

  constructor(
    client: HcClient,
    options: HcCaptureOptions,
  ) {
    this.client = client;
    this.modes = options.modes ?? new ObserverModeProbe(new HcAttach(client.socketPath));
    this.styledPaint = new ObserverStyledPaint(options.paintOpener ?? new HcAttach(client.socketPath, 1_500), options.paintTiming);
    this.ttl = options.ttl ?? DEFAULT_MODE_TTL;
    this.monotonicClock = options.monotonicClock;
  }

  /** Fresh mode evidence for a launch boundary. The history-safety TTL cannot prove a before/after transition. */
  async terminalModes(target: string): Promise<TerminalModes | null> {
    const ref = hcTerminalRef(target);
    if (ref === null) return null;
    try { return await this.modes.modesOf(ref); }
    catch (error) { if (isHcFailure(error)) return null; throw error; }
  }

  private remember(ref: string, unsafe: boolean, ttlMs: number): void {
    const at = this.monotonicClock.nowMs();
    if (this.verdicts.size >= 512) for (const [key, v] of this.verdicts) if (v.until <= at) this.verdicts.delete(key);  // terminals come and go
    this.verdicts.set(ref, { unsafe, until: at + ttlMs });
  }

  /** True when a read with history above the screen must not be made. Unknown is unsafe. */
  private async historyIsUnsafe(ref: string): Promise<boolean> {
    const cached = this.verdicts.get(ref);
    if (cached && this.monotonicClock.nowMs() < cached.until) return cached.unsafe;
    let probe = this.probing.get(ref);
    if (!probe) {
      probe = (async () => {
        const modes = await this.modes.modesOf(ref);
        const unsafe = modes === null || fullScreenHistoryReadIsUnsafe(modes);
        const ttl = modes === null ? this.ttl.unknownMs : unsafe ? this.ttl.unsafeMs : this.ttl.safeMs;
        this.remember(ref, unsafe, ttl);
        return unsafe;
      })().finally(() => { this.probing.delete(ref); });
      this.probing.set(ref, probe);
    }
    return probe;
  }

  /** One read. Null when the target is not there; hc's refusals and an unreachable core throw. */
  private async read(target: string, lines: number): Promise<ReadResult | null> {
    const ref = hcTerminalRef(target);
    if (ref === null) return null;
    try {
      const asked = lines > 0 && await this.historyIsUnsafe(ref) ? 0 : lines;
      const result = await this.client.call<ReadResult>("terminal.read", { terminal: ref, lines: asked });
      if (result.how === "stitched") this.remember(ref, true, this.ttl.unsafeMs);
      return result;
    } catch (err) {
      if (isAbsentFailure(err)) return null;
      throw err;
    }
  }

  /** The tmux adapter returns null for any failed capture; so does this for any failure of hc's or the socket's. */
  private async readOrNull(target: string, lines: number): Promise<ReadResult | null> {
    try {
      return await this.read(target, lines);
    } catch (err) {
      if (isHcFailure(err)) return null;
      throw err;
    }
  }

  /** The last `lines` of history and the screen, each line newline-terminated as tmux prints them; null when empty or unreadable. */
  async capturePaneContent(paneId: string, lines: number = 20, opts?: { escapeSequences?: boolean; joinWrappedLines?: boolean }): Promise<string | null> {
    if (opts?.escapeSequences === true) {
      const ref = hcTerminalRef(paneId);
      return ref === null ? null : this.styledPaint.read(ref);
    }
    return terminated((await this.readOrNull(paneId, lines))?.text);
  }

  /** The visible screen only. */
  async capturePaneScreen(paneId: string): Promise<string | null> {
    return terminated((await this.readOrNull(paneId, 0))?.text);
  }

  /** The whole history and screen. Null unless hc says the read is `complete`: a count taken against a partial history would
   *  show an old line as new (seat-restart-in-place.ts counts Account lines against an earlier capture). */
  async capturePaneHistory(paneId: string): Promise<string | null> {
    const ref = hcTerminalRef(paneId);
    if (ref === null) return null;
    try {
      if (await this.historyIsUnsafe(ref)) return null;  // a screen-only read would pass for the whole history
    } catch (err) {
      if (isHcFailure(err)) return null;
      throw err;
    }
    const result = await this.readOrNull(paneId, WHOLE_HISTORY);
    return result?.complete ? terminated(result.text) : null;
  }

  /**
   * Several seats' text at once, as `capturePanesContent` of the tmux adapter: a Map keyed by the target as given, each entry
   * carrying the time its own chunk was read; `missing` marks a terminal hc says is not there. A read that fails for any other reason
   * leaves its target out, for the caller to read alone. Null when the core cannot be reached and nothing was read. The tmux
   * adapter's `joinWrappedLines` option is accepted, so the two take the same arguments, and has nothing to do: an hc read is
   * joined already (above).
   */
  capturePanesContent(targets: string[], lines: number, clock: Clock, opts?: { joinWrappedLines?: boolean }): Promise<Map<string, PaneCapture> | null>;
  async capturePanesContent(targets: string[], lines: number, clock: Clock): Promise<Map<string, PaneCapture> | null> {
    const out: Map<string, PaneCapture> = new Map();
    let unreachable = false;
    const unique = [...new Set(targets)];
    for (let i = 0; i < unique.length && !unreachable; i += HC_CAPTURE_BATCH) {
      const chunk = unique.slice(i, i + HC_CAPTURE_BATCH);
      const results = await Promise.all(chunk.map(async (target) => {
        try {
          return { target, result: await this.read(target, lines) } as const;
        } catch (err) {
          if (!isHcFailure(err)) throw err;
          return { target, failure: err } as const;
        }
      }));
      const capturedAt = new Date(clock.now());  // when THIS chunk's terminals were read, not when the sweep ends
      for (const entry of results) {
        if ("failure" in entry) {
          if (entry.failure instanceof HcUnavailableError) unreachable = true;
        } else if (entry.result === null) {
          out.set(entry.target, { text: null, capturedAt, missing: true });
        } else {
          out.set(entry.target, { text: terminated(entry.result.text), capturedAt });
        }
      }
    }
    return unreachable && out.size === 0 ? null : out;
  }
}

/** tmux prints every line newline-terminated; hc's text carries no final newline. Empty is null, as `output || null`. */
function terminated(text: string | undefined): string | null {
  if (!text) return null;
  return text.endsWith("\n") ? text : `${text}\n`;
}
