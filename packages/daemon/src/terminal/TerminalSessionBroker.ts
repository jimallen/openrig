import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { TmuxResult, TmuxCursorPosition } from "../adapters/tmux.js";
import { stripPasteTerminators } from "../domain/packet-text.js";
import { HcStreamSession, isStreamHost, type BrokerStreamHost } from "./HcStreamSession.js";
import type { SessionName } from "../domain/session-name.js";

export type { BrokerStreamHost } from "./HcStreamSession.js";

// OPR.0.4.0.38 - real-terminal session broker.
//
// The product invariant from the founder is: NO LIVE TERMINAL LIES. A live
// terminal surface must show the true session state and report honestly when a
// session dies - never a silently stale "live" pane.
//
// Before this slice, every WebSocket connection opened its OWN tmux pipe-pane
// for the same session (the per-connection bug): a second viewer of one seat
// fought the first for output. The broker fixes that: ONE tmux pipe per
// session, MANY subscribers, output fanned out to all, each subscriber seeded
// with a cursor-safe snapshot of the current screen on attach, fixed geometry
// (no client-driven resize), honest session-death reporting to ALL subscribers,
// and full cleanup when the last subscriber leaves.

const PIPE_PANE_POLL_MS = 50;
const MAX_OUTPUT_BUFFER = 64 * 1024;
const DEFAULT_LIVENESS_MS = 2000;

/**
 * Bounded size of the broker-owned recent-output history ring (AC-5 / FR-4).
 * Mirrors the 64KB per-read tail sizing: a session-level window of recent
 * output, replayed to late subscribers so they share the scrollback the
 * earlier subscribers have - NOT per-xterm local. Bounded so a long-lived
 * session never accumulates unbounded memory.
 */
const MAX_HISTORY_BYTES = 64 * 1024;

/**
 * Canonical fixed terminal geometry (FR-7). 90 cols (OPR.0.4.0.39, founder-directed):
 * Claude Code (Ink) + Codex CLI are RESPONSIVE TUIs that reflow to whatever width they
 * are given - they have no required width; 80 is the legacy fallback that users find
 * too narrow, so 90 sits comfortably above the 80 floor while being narrower than 120 so
 * the scaled static/live mirror reads bigger (more legible) in the topology grid cells.
 * 27 rows gives the classic-terminal 1.72:1 landscape shape (90x27 = ~650x378px, matching the canonical 80x24 aspect) (founder: classic terminal rectangle) while staying a workable agent-TUI height; subscribers fit/scroll/pan their
 * viewport but never resize the pane - so multiple viewers cannot shrink the session to
 * the smallest one. MUST stay in sync with the client mirror LIVE_TERMINAL_COLS
 * (packages/ui/.../terminal/terminal-geometry.ts) - the xterm grid must match the pane.
 */
export const CANONICAL_COLS = 90;
export const CANONICAL_ROWS = 27;

/** A connected viewer of one broker. The route adapts a WebSocket to this. */
export interface TerminalSubscriber {
  send(data: string): void;
  close(code: number, reason: string): void;
  /**
   * The terminal's size in cells, told before the first byte of a stream host's paint and whenever it changes. A stream host
   * (herdr-core) has no fixed geometry: the viewer is an observer and follows the size of the terminal, because a reader that
   * is not an observer would resize the person's program (spike 3). A subscriber that ignores this draws a paint made for another
   * size; the tmux host never calls it, as it pins CANONICAL_COLS x CANONICAL_ROWS.
   */
  size?(cols: number, rows: number): void;
}

/**
 * The subset of TmuxAdapter the broker drives. Declared structurally so the
 * broker is unit-testable with a plain mock; the real TmuxAdapter satisfies it.
 */
export interface BrokerTmux {
  humanInput?<T>(name: string, fn: () => Promise<T>): Promise<T>;
  hasSession(name: string): Promise<boolean>;
  setWindowOption(name: string, option: string, value: string): Promise<TmuxResult>;
  resizeWindow(name: string, cols: number, rows: number): Promise<TmuxResult>;
  startPipePane(name: string, outputPath: string): Promise<TmuxResult>;
  stopPipePane(name: string): Promise<TmuxResult>;
  sendKeys(name: string, keys: string[]): Promise<TmuxResult>;
  sendText(name: string, text: string): Promise<TmuxResult>;
  capturePaneScreen(name: string): Promise<string | null>;
  getPaneCursorPosition(name: string): Promise<TmuxCursorPosition | null>;
  /** Capture the last `lines` lines INCLUDING scrollback history (tmux
   *  capture-pane -S -lines). Used for the per-subscriber scroll-back window. */
  capturePaneContent(name: string, lines: number): Promise<string | null>;
}

export interface BrokerOptions {
  /** File-tail poll interval (ms). Default 50. */
  pollMs?: number;
  /** Session-liveness probe interval (ms). Default 2000. */
  livenessMs?: number | undefined;
  /** Canonical pane width. Default CANONICAL_COLS (90). */
  cols?: number;
  /** Canonical pane height. Default CANONICAL_ROWS (27). */
  rows?: number;
  /** Bounded size of the recent-output history ring in bytes. Default 64KB. */
  maxHistoryBytes?: number;
  /** Called when the broker has no remaining subscribers (or open failed). */
  onEmpty?: ((sessionName: SessionName) => void) | undefined;
}

/** Client-driven input. There is deliberately NO resize message (FR-7). */
export type TerminalInputMessage =
  | { type: "keys"; keys: string[] }
  | { type: "text"; text: string };

/** ANSI 1-based absolute cursor move (terminal coords are 1-based; tmux is 0-based). */
export function cursorPositionEscape(x: number, y: number): string {
  return `\x1b[${String(y + 1)};${String(x + 1)}H`;
}

/**
 * Build the cursor-safe seed escape sequence for a captured screen. Each row is
 * painted with an ABSOLUTE cursor move so the client renders the screen at the
 * exact same rows tmux has it - never a relative append that drifts as content
 * scrolls. Normalizes CRLF, drops one trailing print newline, and (when a pane
 * height is known and the capture is taller) keeps only the last `height` rows.
 * Lifted from the FR-4 seed work.
 */
export function screenSnapshotEscape(
  snapshot: string,
  cursor: { x: number; y: number; height?: number } | null,
): string {
  const normalized = snapshot.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const withoutTrailingPrintNewline = normalized.endsWith("\n")
    ? normalized.slice(0, -1)
    : normalized;
  const rows = withoutTrailingPrintNewline.split("\n");
  const visibleRows = cursor?.height && rows.length > cursor.height
    ? rows.slice(rows.length - cursor.height)
    : rows;

  const paintedRows = visibleRows
    .map((row, index) => `\x1b[${String(index + 1)};1H${row}`)
    .join("");

  return `\x1b[2J${paintedRows}${cursor ? cursorPositionEscape(cursor.x, cursor.y) : "\x1b[H"}`;
}

/**
 * Raw pipe output from a full-screen TUI is a repaint stream, not durable
 * scrollback. Replaying cursor-addressed history into a fresh xterm before the
 * current snapshot causes stale prompt/status rows to appear above or under the
 * real screen. Preserve the AC-5 shared-history behavior for plain line output
 * (and simple SGR color), but skip history that contains cursor movement,
 * erase, alternate-screen, OSC, or carriage-return repaint semantics.
 */
export function isSafeHistoryReplay(data: string): boolean {
  if (!data) return false;
  if (/\r(?!\n)/.test(data)) return false;

  const esc = String.fromCharCode(0x1b);
  const bel = String.fromCharCode(0x07);
  const escapePattern = new RegExp(
    `${esc}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${bel}]*(?:${bel}|${esc}\\\\)|[()][ -~]|[@-Z\\\\-_])`,
    "g",
  );
  let match: RegExpExecArray | null;
  while ((match = escapePattern.exec(data)) !== null) {
    const sequence = match[0];
    const final = sequence.at(-1);
    if (final !== "m") return false;
  }
  return true;
}

/**
 * One broker per live session. On tmux it owns a single pipe-pane and fans its output out to every attached subscriber. On a
 * stream host (herdr-core, `BrokerStreamHost`) it is HcStreamSession: one observer attach per subscriber, no pipe, no ring.
 * The tmux half goes when tmux does.
 */
export class TerminalSessionBroker {
  readonly sessionName: SessionName;
  /** Set when the host is herdr-core: every public method below then delegates to it and the tmux fields stay idle. */
  private readonly stream: HcStreamSession | null;
  private readonly tmux: BrokerTmux;
  private readonly pollMs: number;
  private readonly livenessMs: number;
  private readonly cols: number;
  private readonly rows: number;
  private readonly maxHistoryBytes: number;
  private readonly onEmpty: ((sessionName: SessionName) => void) | undefined;

  private readonly subscribers: Set<TerminalSubscriber> = new Set();
  // Subscribers whose attach is still in flight (awaiting the pipe open or their seed), not yet in `subscribers` (workspaces-6pvj).
  // A detach of one removes it here, and the attach, when it resumes, finds it gone: it never joins the fanout, and the broker
  // tears down if nobody else is live or still attaching. Without this a detach mid-attach did nothing and the attach then added
  // the gone subscriber, keeping its timers and the openrig-term-* directory with no viewer.
  private readonly attaching: Set<TerminalSubscriber> = new Set();
  // OPR.0.4.0.39: per-subscriber scroll-back offset (lines above the live bottom).
  // 0/absent = live. A scrolled subscriber is PAINTED a tmux history window and is
  // SKIPPED by the live fanout (so live output doesn't yank it back); read-only on
  // the pane (capture-pane), so every viewer scrolls independently and nobody else's
  // live view is disturbed (multi-subscriber-safe scrollback - vs pane-global copy-mode).
  private readonly scrollOffsets: Map<TerminalSubscriber, number> = new Map();
  // Broker-owned recent-output ring (AC-5): raw fanned-out bytes, bounded,
  // replayed to late subscribers so their scrollback matches the earlier ones.
  private history: string[] = [];
  private historyBytes = 0;
  private outputPath: string | null = null;
  /** The private directory (mkdtemp, 0700) the output file lives in (workspaces-rxn); removed with it. */
  private outputDir: string | null = null;
  private pipeActive = false;
  private tailInterval: ReturnType<typeof setInterval> | null = null;
  private livenessInterval: ReturnType<typeof setInterval> | null = null;
  private lastSize = 0;
  private outputDecoder = new StringDecoder("utf8");
  private inputQueue: Promise<void> = Promise.resolve();
  // Singleflight the pipe-open as a shared promise so EVERY concurrent attach
  // awaits the SAME open result before it seeds/adds (a bare boolean would let a
  // later attach add itself before the open result is known, then never be
  // closed if the open fails). Null until the first attach starts the open.
  private openPromise: Promise<{ ok: true } | { ok: false; code: number; reason: string }> | null = null;
  private tailStarted = false;
  private torndown = false;
  // The honest close reason a subscriber should get if it resumes (after an
  // async open/seed) to find the broker already torn down. Set on every
  // teardown path so a late/racing attach never goes silently live.
  private lastClose: { code: number; reason: string } | null = null;

  constructor(sessionName: SessionName, host: BrokerTmux | BrokerStreamHost, opts: BrokerOptions = {}) {
    this.sessionName = sessionName;
    this.stream = isStreamHost(host) ? new HcStreamSession(sessionName, host, opts.onEmpty) : null;
    this.tmux = host as BrokerTmux;  // read only when `stream` is null
    this.pollMs = opts.pollMs ?? PIPE_PANE_POLL_MS;
    this.livenessMs = opts.livenessMs ?? DEFAULT_LIVENESS_MS;
    this.cols = opts.cols ?? CANONICAL_COLS;
    this.rows = opts.rows ?? CANONICAL_ROWS;
    this.maxHistoryBytes = opts.maxHistoryBytes ?? MAX_HISTORY_BYTES;
    this.onEmpty = opts.onEmpty;
  }

  get subscriberCount(): number {
    return this.stream ? this.stream.subscriberCount : this.subscribers.size;
  }

  /** Current size of the broker-owned history ring in bytes (bounded). A stream host keeps none: the paint is the seed. */
  get historyByteLength(): number {
    return this.historyBytes;
  }

  /** The session-scoped pipe output file (one per session). Null until open. */
  get pipeOutputPath(): string | null {
    return this.outputPath;
  }

  /**
   * Attach a subscriber. The FIRST subscriber stands up the single pipe-pane
   * (fixed geometry, one outputPath, tail + liveness). Every subscriber - first
   * or later - is seeded with the current screen BEFORE it joins the fanout, so
   * it sees coherent state immediately and does not depend on a resize message.
   */
  async attach(sub: TerminalSubscriber): Promise<void> {
    if (this.stream) return this.stream.attach(sub);
    if (this.torndown) {
      this.closeTorndown(sub);
      return;
    }
    this.attaching.add(sub);
    // Start the single pipe-open exactly once; every concurrent attach awaits
    // the SAME result before it seeds/adds.
    if (!this.openPromise) {
      this.openPromise = this.openPipe();
    }
    const open = await this.openPromise;

    // The broker may have been torn down while we awaited - a co-waiter's open
    // failed, or the session died. Close this subscriber HONESTLY; never leave a
    // live-looking subscriber on a dead broker (the no-live-terminal-lies rule).
    if (this.isTorndown()) {
      this.attaching.delete(sub);
      this.closeTorndown(sub);
      return;
    }

    if (!open.ok) {
      this.attaching.delete(sub);
      // Open failed: remember the reason and tear down ONCE, then close THIS
      // subscriber. Every co-waiter takes a torndown branch and closes with the
      // same remembered reason - none is left live.
      this.lastClose = { code: open.code, reason: open.reason };
      this.torndown = true;
      this.teardownResources();
      this.onEmpty?.(this.sessionName);
      sub.close(open.code, open.reason);
      return;
    }

    if (this.withdrawn(sub)) return;
    // Open succeeded: seed this subscriber (ring replay + current screen) BEFORE
    // it joins the fanout.
    await this.seed(sub);
    // RECHECK after the async seed: liveness/dispose may have torn the broker
    // down while the capture was pending. Never add a subscriber to a dead
    // broker - close it honestly with the remembered teardown reason.
    if (this.isTorndown()) {
      this.attaching.delete(sub);
      this.closeTorndown(sub);
      return;
    }
    if (this.withdrawn(sub)) return;
    this.attaching.delete(sub);
    this.subscribers.add(sub);
    if (!this.tailStarted) {
      this.tailStarted = true;
      this.startTail();
      this.startLiveness();
    }
  }

  /**
   * True when `sub` was detached while its attach was in flight (workspaces-6pvj): it must not join the fanout. With nobody live and
   * nobody else still attaching, the broker then tears down as a last detach would.
   */
  private withdrawn(sub: TerminalSubscriber): boolean {
    if (this.attaching.has(sub)) return false;
    if (this.subscribers.size === 0 && this.attaching.size === 0) this.teardownUnwatched();
    return true;
  }

  /** The last viewer is gone: stop the pipe, remove the output file and its directory, and evict. */
  private teardownUnwatched(): void {
    // Reached from the tail timer too (startTail -> fanout -> detach), so a rejection here has no caller to
    // hand it to: teardown catches its own pipe stop and file removal, which leaves a throwing onEmpty (workspaces-zqai).
    this.teardown().catch((err: unknown) => { console.warn(`[terminal-broker] teardown of ${this.sessionName} failed: ${err instanceof Error ? err.message : String(err)}`); });
  }

  private isTorndown(): boolean {
    return this.torndown;
  }

  /** Close a subscriber that resumed after teardown, with the remembered reason. */
  private closeTorndown(sub: TerminalSubscriber): void {
    const c = this.lastClose ?? { code: 1011, reason: "terminal broker unavailable" };
    try {
      sub.close(c.code, c.reason);
    } catch {
      // already-closed subscriber is fine
    }
  }

  /** Forward client input to tmux, serialized so rapid input keeps order (FR-3). */
  async input(msg: TerminalInputMessage): Promise<void> {
    if (this.stream) return this.stream.input(msg);
    if (this.torndown) return;
    await this.enqueueInput(async () => {
      const write = async () => {
        if (msg.type === "keys") await this.tmux.sendKeys(this.sessionName, msg.keys);
        // A `text` message is a bracketed paste: a paste-end sequence inside it would close the paste early and
        // let the rest run as typed keys (OF-148). Removed here; `keys` messages are key input and stay as sent.
        else await this.tmux.sendText(this.sessionName, stripPasteTerminators(msg.text));
      };
      if (this.tmux.humanInput) await this.tmux.humanInput(this.sessionName, write);
      else await write();
    });
  }

  /**
   * OPR.0.4.0.39: per-subscriber scroll-back. `offset` = lines above the live
   * bottom (0 = live). Reads tmux scrollback via capture-pane (READ-ONLY on the
   * pane, so it never disturbs the live view of OTHER subscribers) and paints the
   * windowed history to THIS subscriber. At offset 0 it repaints the current screen
   * and the subscriber rejoins the live fanout.
   */
  async scroll(sub: TerminalSubscriber, offset: number): Promise<void> {
    if (this.stream) return this.stream.scroll(sub, offset);
    if (this.torndown || !this.subscribers.has(sub)) return;
    const clamped = Math.max(0, Math.floor(offset));
    if (clamped === 0) {
      this.scrollOffsets.delete(sub);
      await this.repaintScreen(sub);
      return;
    }
    this.scrollOffsets.set(sub, clamped);
    // tmux `capture-pane -p -S -(offset+rows)` returns a buffer that ENDS at the live
    // bottom (verified against real tmux: `-S -N` returns ~N history lines above the
    // visible screen PLUS the screen, ending at the bottom row). To show a window
    // `offset` lines ABOVE the live bottom, the slice must be BOTTOM-anchored: drop
    // the last `offset` lines (toward live) and take the `rows` above them. Slicing
    // the TOP `rows` would jump a whole extra screen up on the first wheel notch.
    let content: string | null;
    try {
      content = await this.tmux.capturePaneContent(this.sessionName, clamped + this.rows);
    } catch {
      content = null;
    }
    if (content === null) return;
    const lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    // Drop a single trailing empty line (capture-pane's trailing newline) so the last
    // element is the true live-bottom row and the offset stays honest.
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const bottom = lines.length - clamped; // exclusive end: the window sits `offset` up
    const window = bottom <= this.rows
      ? lines.slice(0, this.rows) // scrolled at/past the top of history: oldest screenful
      : lines.slice(bottom - this.rows, bottom);
    try {
      sub.send(screenSnapshotEscape(window.join("\n"), null));
    } catch { /* dead subscriber */ }
  }

  /** Repaint the current visible screen to ONE subscriber (scroll-back to live). */
  private async repaintScreen(sub: TerminalSubscriber): Promise<void> {
    let snapshot: string | null;
    let cursor: TmuxCursorPosition | null;
    try { snapshot = await this.tmux.capturePaneScreen(this.sessionName); } catch { snapshot = null; }
    try { cursor = await this.tmux.getPaneCursorPosition(this.sessionName); } catch { cursor = null; }
    if (snapshot !== null) {
      try { sub.send(screenSnapshotEscape(snapshot, cursor)); } catch { /* dead */ }
    }
  }

  /**
   * Detach a subscriber. The broker SURVIVES while other subscribers remain
   * (FR-6); the LAST detach tears the pipe down and deletes the temp file.
   */
  detach(sub: TerminalSubscriber): void {
    if (this.stream) { this.stream.detach(sub); return; }
    // Still attaching: the attach finds it gone when it resumes and ends the broker if it was the last (workspaces-6pvj).
    if (this.attaching.delete(sub)) return;
    if (!this.subscribers.delete(sub)) return;
    this.scrollOffsets.delete(sub);
    // A viewer still attaching keeps the broker: it joins when its attach resumes, or ends the broker then if it was withdrawn.
    if (this.subscribers.size === 0 && this.attaching.size === 0) this.teardownUnwatched();
  }

  /** Force teardown (used by the registry/route on shutdown and by tests). */
  dispose(): void {
    if (this.stream) { this.stream.dispose(); return; }
    if (this.torndown) return;
    this.lastClose = { code: 1011, reason: "terminal broker unavailable" };
    this.torndown = true;
    this.subscribers.clear();
    this.scrollOffsets.clear();
    if (this.pipeActive) {
      this.pipeActive = false;
      const ignoreStopPipeError = (): void => undefined;
      void this.tmux.stopPipePane(this.sessionName).catch(ignoreStopPipeError);
    }
    this.teardownResources();
    this.onEmpty?.(this.sessionName);
  }

  private async openPipe(): Promise<{ ok: true } | { ok: false; code: number; reason: string }> {
    // Close codes mirror the pre-broker route so the UI keeps its semantics:
    // 1008 (policy) = the session genuinely does not exist; 1011 (server error)
    // = the pipe/temp-file machinery failed. Both are honest; neither is a lie.
    const alive = await this.tmux.hasSession(this.sessionName);
    if (!alive) return { ok: false, code: 1008, reason: `session not found: ${this.sessionName}` };

    // FR-7 fixed geometry: window-size manual so tmux will NOT auto-shrink the
    // window to the smallest attached client; then the canonical width/height
    // ONCE. Deliberately NOT aggressive-resize, which does the opposite.
    const ignoreResizeError = (): void => undefined;
    await this.tmux.setWindowOption(this.sessionName, "window-size", "manual").catch(ignoreResizeError);
    await this.tmux.resizeWindow(this.sessionName, this.cols, this.rows).catch(ignoreResizeError);

    // workspaces-rxn (from the kgu census): the output file used to be a PREDICTABLE name directly in the shared system temp dir, created
    // without O_EXCL, so another local user could pre-create it (a link, or a file of their own) and read or redirect a seat's terminal
    // output. It now lives in a private directory (mkdtemp: an unpredictable name, mode 0700, this user's) and is created exclusively,
    // never through a link, at 0600, as tmux.ts's send-script file is. pipe-pane appends to it and the tail reads it there; no other
    // user can reach the directory.
    let outputDir: string;
    try {
      outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-term-"));
    } catch (err) {
      return { ok: false, code: 1011, reason: `pipe output directory failed: ${String(err)}` };
    }
    this.outputDir = outputDir;
    const outputPath = path.join(outputDir, `${this.sessionName.replace(/[^a-zA-Z0-9@-]/g, "_")}.log`);
    try {
      fs.closeSync(fs.openSync(outputPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600));
    } catch (err) {
      return { ok: false, code: 1011, reason: `pipe output file failed: ${String(err)}` };
    }
    this.outputPath = outputPath;

    const pipe = await this.tmux.startPipePane(this.sessionName, outputPath);
    if (!pipe.ok) {
      return { ok: false, code: 1011, reason: `pipe-pane failed: ${pipe.message}` };
    }
    this.pipeActive = true;

    // Nudge a redraw so the freshly attached pipe captures current pane content
    // (parity with the prior single-connection behavior; FR-9 no regression).
    const ignoreSendKeysError = (): void => undefined;
    await this.tmux.sendKeys(this.sessionName, ["", ""]).catch(ignoreSendKeysError);
    return { ok: true };
  }

  private async seed(sub: TerminalSubscriber): Promise<void> {
    // AC-5: replay the broker-owned recent-output ring FIRST so the late
    // subscriber's xterm builds the same scrollback the earlier subscribers
    // have for plain terminal streams. Cursor-addressed TUI repaint history is
    // not scrollback; replaying it corrupts late subscribers, so those sessions
    // seed from the current visible-screen snapshot only.
    if (this.historyBytes > 0) {
      const history = this.history.join("");
      if (isSafeHistoryReplay(history)) {
        try { sub.send(history); } catch { /* dead subscriber */ }
      }
    }
    // Best-effort: a failed capture (or an adapter without the seed methods)
    // must never break the attach - the tail still streams live output.
    let snapshot: string | null;
    let cursor: TmuxCursorPosition | null;
    try {
      snapshot = await this.tmux.capturePaneScreen(this.sessionName);
    } catch {
      snapshot = null;
    }
    try {
      cursor = await this.tmux.getPaneCursorPosition(this.sessionName);
    } catch {
      cursor = null;
    }
    if (snapshot != null) {
      try {
        sub.send(screenSnapshotEscape(snapshot, cursor));
      } catch {
        // a dead subscriber is harmless here; the route handles its own close
      }
    }
  }

  private startTail(): void {
    if (this.tailInterval) return;
    this.tailInterval = setInterval(() => {
      const p = this.outputPath;
      if (!p) return;
      try {
        const stat = fs.statSync(p);
        if (stat.size > this.lastSize) {
          const fd = fs.openSync(p, "r");
          const buf = Buffer.alloc(Math.min(stat.size - this.lastSize, MAX_OUTPUT_BUFFER));
          fs.readSync(fd, buf, 0, buf.length, this.lastSize);
          fs.closeSync(fd);
          this.lastSize += buf.length;
          // A pipe write or the read bound can split a multibyte character.
          // Retain its pending bytes until the next poll before broadcasting.
          const output = this.outputDecoder.write(buf);
          if (output) this.fanout(output);
        }
      } catch {
        // transient stat/read failures are tolerated; liveness owns death
      }
    }, this.pollMs);
  }

  private fanout(data: string): void {
    // Feed the broker-owned ring from the SAME single tail that fans out, so
    // late subscribers can replay the recent window before going live (AC-5).
    this.appendHistory(data);
    // One subscriber whose send throws must not break delivery to the others,
    // and it should be detached cleanly (a throwing send means a dead socket).
    let dead: TerminalSubscriber[] | null = null;
    for (const sub of this.subscribers) {
      // OPR.0.4.0.39: a subscriber scrolled back into history is viewing a static
      // tmux capture window; skip the live fanout so output does not overwrite it.
      // It rejoins live when it scrolls back to the bottom (offset 0).
      if ((this.scrollOffsets.get(sub) ?? 0) > 0) continue;
      try {
        sub.send(data);
      } catch {
        (dead ??= []).push(sub);
      }
    }
    // Detach AFTER the loop so we never mutate the set mid-iteration.
    if (dead) {
      for (const sub of dead) this.detach(sub);
    }
  }

  /** Append to the bounded ring, dropping oldest chunks past the byte cap. */
  private appendHistory(data: string): void {
    if (!data) return;
    this.history.push(data);
    this.historyBytes += Buffer.byteLength(data, "utf-8");
    // Keep at least the most recent chunk so a single large burst is never
    // fully discarded; otherwise drop oldest until within the cap.
    while (this.historyBytes > this.maxHistoryBytes && this.history.length > 1) {
      const dropped = this.history.shift();
      if (dropped === undefined) break;
      this.historyBytes -= Buffer.byteLength(dropped, "utf-8");
    }
  }

  private startLiveness(): void {
    if (this.livenessInterval) return;
    this.livenessInterval = setInterval(() => {
      this.tmux
        .hasSession(this.sessionName)
        .then((alive) => {
          if (!alive) this.handleSessionDeath();
        })
        .catch(() => {
          this.handleSessionDeath();
        });
    }, this.livenessMs);
  }

  /** FR-5: a dead session closes ALL subscribers honestly - never silent stale-live. */
  private handleSessionDeath(): void {
    if (this.torndown) return;
    this.lastClose = { code: 1001, reason: "tmux session terminated" };
    this.torndown = true;
    const subs = [...this.subscribers];
    this.subscribers.clear();
    if (this.pipeActive) {
      this.pipeActive = false;
      const ignoreStopPipeError = (): void => undefined;
      void this.tmux.stopPipePane(this.sessionName).catch(ignoreStopPipeError);
    }
    this.teardownResources();
    for (const sub of subs) {
      try {
        sub.close(1001, "tmux session terminated");
      } catch {
        // already-closed subscriber is fine
      }
    }
    this.onEmpty?.(this.sessionName);
  }

  private async teardown(): Promise<void> {
    if (this.torndown) return;
    this.lastClose = { code: 1011, reason: "terminal broker unavailable" };
    this.torndown = true;
    if (this.pipeActive) {
      this.pipeActive = false;
      const ignoreStopPipeError = (): void => undefined;
      await this.tmux.stopPipePane(this.sessionName).catch(ignoreStopPipeError);
    }
    this.teardownResources();
    this.onEmpty?.(this.sessionName);
  }

  private teardownResources(): void {
    if (this.tailInterval) {
      clearInterval(this.tailInterval);
      this.tailInterval = null;
    }
    if (this.livenessInterval) {
      clearInterval(this.livenessInterval);
      this.livenessInterval = null;
    }
    if (this.outputPath) {
      try {
        fs.unlinkSync(this.outputPath);
      } catch {
        // temp file may already be gone
      }
      this.outputPath = null;
    }
    if (this.outputDir) {
      // The private directory goes with its file (workspaces-rxn). rmdir, never a recursive delete: it removes the directory only when it is
      // empty (the file was unlinked above), so a wrong value here can never take anything else with it.
      try {
        fs.rmdirSync(this.outputDir);
      } catch {
        // already gone, or not empty: left in place rather than deleted recursively
      }
      this.outputDir = null;
    }
    this.lastSize = 0;
    this.outputDecoder = new StringDecoder("utf8");
    // Clear the history ring so a torn-down broker leaks no retained output.
    this.history = [];
    this.historyBytes = 0;
  }

  private enqueueInput(op: () => Promise<void>): Promise<void> {
    const run = this.inputQueue.then(op, op);
    const ignoreInputQueueError = (): void => undefined;
    this.inputQueue = run.catch(ignoreInputQueueError);
    return run;
  }
}

/**
 * Daemon-owned registry of brokers keyed by canonical session name. Create the
 * broker on the first subscriber for a session; reuse it for later subscribers
 * (so only one pipe-pane exists per session); evict it when it empties.
 */
export class TerminalBrokerRegistry {
  private readonly tmux: BrokerTmux | BrokerStreamHost;
  private readonly opts: BrokerOptions;
  private readonly brokers: Map<string, TerminalSessionBroker> = new Map();

  constructor(tmux: BrokerTmux | BrokerStreamHost, opts: BrokerOptions = {}) {
    this.tmux = tmux;
    this.opts = opts;
  }

  get size(): number {
    return this.brokers.size;
  }

  get(sessionName: SessionName): TerminalSessionBroker | undefined {
    return this.brokers.get(sessionName);
  }

  /** Get-or-create the broker for a session, attach the subscriber, return the broker. */
  async attach(sessionName: SessionName, sub: TerminalSubscriber): Promise<TerminalSessionBroker> {
    let broker = this.brokers.get(sessionName);
    if (!broker) {
      broker = new TerminalSessionBroker(sessionName, this.tmux, {
        ...this.opts,
        onEmpty: (name) => {
          this.brokers.delete(name);
          this.opts.onEmpty?.(name);
        },
      });
      this.brokers.set(sessionName, broker);
    }
    try {
      await broker.attach(sub);
    } catch (error) {
      // A rejected open never registers the subscriber, so detach cannot evict
      // this broker or remove a partially created output file.
      broker.dispose();
      throw error;
    }
    return broker;
  }
}
