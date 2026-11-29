// Seat Messaging, stage S2: the `LastHop` of a Codex seat, one attempt at getting a marked message into the prompt. Repeating an
// attempt is safe because the gate drops a repeat, so this never works out what became of an earlier one: it reads the composer once.
//
// A core restart between the paste and the Enter leaves the text staged, and a second paste would put a second copy behind it. s0 M8
// measured the window (0.2 to 0.4 s) and that Enter alone completes it with one turn. So a staged copy of THIS message gets Enter
// only, when its marker shows. A paste over about 1000 characters collapses to `› [Pasted Content 1610 chars]`, marker hidden (s0 M4): a
// size proves nothing, so that placeholder cannot be told from a person's paste, and under Jim's rule what cannot be told apart is a draft.
//
// Anything else in the composer is a person's draft, or something unknown. Enter would submit it and a paste would join it, so the
// attempt pauses, and goes the moment the composer clears. An attempt never clears the composer.
//
// Codex takes both routine and urgent messages while the seat is working: Codex takes text
// submitted mid-turn into that turn (measured on 0.166.0 through `hc send --if working`: one task, the second prompt recorded as a user
// message inside it, and the answer it asked for). It is typed only on hc's own condition that the seat is still working, so a turn that
// ended after the read is not typed into blind: hc refuses (`status_mismatch`) and the next attempt finds the seat at rest. The blocked,
// draft and unreadable checks are the same for both classes.

import { HcError, HcOutcomeUnknownError, HcUnavailableError, type HcClient, type HcTerminal } from "./hc-client.js";
import { hcTerminalName } from "./hc-host.js";
import type { LastHop, LastHopResult, SeatMessage } from "../domain/seat-messaging/ports.js";

const PROMPT_LINE = /^\s*› ?(.*)$/;
/** Codex's empty composer (0.166.0, s0 M4). */
const EMPTY_COMPOSER = "Ask Codex to do anything";
// The reader recognizes the whole placeholder after the prompt glyph and its separating space. If it cannot fit on one line,
// a bare prompt can conceal a wrapped draft on the next line; never treat that pane as empty. Codex 0.166.0 leaves the last
// column unused: measured at widths 26 and 27 in an isolated tmux session (workspaces-r8w6).
const MIN_READABLE_COLUMNS = Array.from(`› ${EMPTY_COMPOSER}`).length + 1;
/** hc statuses of a seat at its prompt, no turn running. `error` is a turn that ended in an error, for example a Codex content-safety block:
 *  the seat is back at its prompt and takes input (workspaces-b0jr: read as busy, it held a seat's messages for 4.5 h). The composer checks
 *  below still decide what may be typed. hc-delivery's own at-rest set leaves `error` out on purpose: it proves a send was lost. */
const AT_REST = new Set(["idle", "done", "error"]);

export type ComposerRead =
  | { kind: "empty" }
  /** `lines`: the composer's own block. `below`: everything under the prompt line, which is where a body's blank lines, its ` · ` lines
   *  and its unindented lines put its marker, so the marker check reads this. */
  | { kind: "text"; lines: string[]; below: string[] }
  /** No composer on the screen: nothing can be said about what is staged. */
  | { kind: "unreadable" };

/** The composer is the screen's last `›` block: that line and the indented lines under it, down to the footer's first line. */
export function readCodexComposer(screen: string): ComposerRead {
  const lines = screen.replace(/\n+$/, "").split("\n");
  let start = lines.length - 1;
  while (start >= 0 && !PROMPT_LINE.test(lines[start]!)) start -= 1;
  if (start < 0) return { kind: "unreadable" };
  const first = PROMPT_LINE.exec(lines[start]!)![1]!.trimEnd();
  if (first === EMPTY_COMPOSER) {
    // An immediate continuation could be draft text, including text resembling a footer.
    const next = lines[start + 1];
    if (next !== undefined && next.trim() !== "") return { kind: "unreadable" };
    // Codex's empty layout is the placeholder, blank lines, then nothing or ONE block: the footer, whose first line holds ` · `. The
    // 200-line history read can omit that line and leave only the shortcut footer. Anything
    // else below is draft text under a first line that reads like the placeholder: a first line without ` · ` (workspaces-09uy F1), or a
    // second block after a blank line, which makes the first one draft text however footer-like it looks (F1b).
    const rest = lines.slice(start + 1);
    const top = rest.findIndex((line) => line.trim() !== "");
    if (top < 0) return { kind: "empty" };
    const block = rest.slice(top);
    if (block.length === 1 && block[0]!.trim() === "? for shortcuts") return { kind: "empty" };
    return block[0]!.includes(" · ") && block.every((line) => line.trim() !== "") ? { kind: "empty" } : { kind: "unreadable" };
  }
  const block = [first];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "" || line.includes(" · ") || !line.startsWith("  ")) break;
    block.push(line.trim());
  }
  // An unindented line directly after a bare prompt could be wrapped or multiline draft text. Its boundary is unknown, so neither paste nor Enter is safe.
  const next = lines[start + 1];
  if (first === "" && block.length === 1 && next !== undefined && next.trim() !== "" && !next.startsWith("  ")) return { kind: "unreadable" };
  return first === "" && block.length === 1 ? { kind: "empty" } : { kind: "text", lines: block, below: [first, ...lines.slice(start + 1).map((line) => line.trim())] };
}

function lastMarkerLine(body: string): string | null {
  const line = body.trimEnd().split("\n").pop() ?? "";
  return line.startsWith("[openrig-msg ") ? line : null;
}

/** Is what is staged this message? Only its visible marker says so. A collapsed paste shows a length, which a person's paste can match,
 *  and Enter would send their words, so it is held. */
export function composerHoldsMessage(lines: readonly string[], body: string): boolean {
  const marker = lastMarkerLine(body);
  if (marker === null) return false;
  // Whole lines only: a draft quoting a marker mid-line is a person's. Lines join only to undo a narrow seat's wrap.
  const whole = marker.replace(/\s+/g, "");
  return lines.some((_, start) => {
    let joined = "";
    for (const line of lines.slice(start)) {
      joined += line.replace(/\s+/g, "");
      if (joined.length >= whole.length) return joined === whole;
    }
    return false;
  });
}

export type StagedDecision = "paste" | "enter_only" | "draft" | "unreadable";

export function decideStagedAttempt(composer: ComposerRead, body: string): StagedDecision {
  if (composer.kind === "empty") return "paste";
  if (composer.kind === "unreadable") return "unreadable";
  return composerHoldsMessage(composer.below, body) ? "enter_only" : "draft";
}

export interface CodexPasteInput {
  /** The paste and the Enter, as one core call. `ifStatus`: hc types only if the seat's status is exactly this, else refuses with
   *  `status_mismatch`. */
  submitText(seat: string, text: string, options?: { ifStatus?: "working" }): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
  sendKeys(seat: string, keys: string[]): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
}

export class CodexPasteHop implements LastHop {
  constructor(private readonly client: Pick<HcClient, "call">, private readonly input: CodexPasteInput,
    private readonly log: (line: string) => void = (line) => console.warn(line)) {}

  /** workspaces-xzle: this hop types the text it is given and writes no spool. Its composer read holds an urgent text behind anything staged. */
  goesWithoutSpool(): boolean { return true; }

  async attempt(message: SeatMessage): Promise<LastHopResult> {
    const terminal = hcTerminalName(message.seat);
    let screen: string;
    let seat: HcTerminal;
    try {
      seat = await this.client.call<HcTerminal>("terminal.get", { terminal });
      if (seat.state !== "live") return { kind: "paused", reason: "seat_stopped" };
      screen = (await this.client.call<{ text: string }>("terminal.read", { terminal, lines: 200 })).text;
    } catch (err) {
      if (err instanceof HcError && err.kind === "not_found") return { kind: "paused", reason: "seat_stopped" };
      if (err instanceof HcUnavailableError || err instanceof HcOutcomeUnknownError) return { kind: "paused", reason: "seat_stopped" };
      throw err;
    }
    const status = seat.status?.state ?? null;
    if (status === "blocked") return { kind: "paused", reason: "blocked" };
    const steer = status === "working";
    if (!steer && (status === null || !AT_REST.has(status))) return { kind: "paused", reason: "busy" };

    const unreadable = (): LastHopResult => {
      const width = Number.isInteger(seat.cols) && seat.cols > 0 ? `${seat.cols} columns wide` : "width unknown";
      this.log(`codex-paste-hop: ${message.seat} screen_unreadable: pane ${width}`);
      return { kind: "paused", reason: "screen_unreadable" };
    };
    if (!Number.isInteger(seat.cols) || seat.cols <= 0 || seat.cols < MIN_READABLE_COLUMNS) return unreadable();
    const decision = decideStagedAttempt(readCodexComposer(screen), message.body);
    if (decision === "draft") return { kind: "paused", reason: "draft" };
    if (decision === "unreadable") return unreadable();
    const sent = decision === "enter_only" ? await this.input.sendKeys(message.seat, ["Enter"])
      : await this.input.submitText(message.seat, message.body, ...(steer ? [{ ifStatus: "working" as const }] : []));
    if (sent.ok) return { kind: "sent" };
    if (sent.code === "status_mismatch") return { kind: "paused", reason: "busy" };
    // The gate is what says whether it landed. Only a refusal the core gave outright is a reason not to come back.
    return sent.code === "seat_blocked" ? { kind: "paused", reason: "blocked" } : { kind: "refused", reason: sent.code };
  }
}
