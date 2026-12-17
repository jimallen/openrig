// S2, the Codex last hop. An attempt that pastes over a staged copy types the message twice, and one that presses Enter on a person's
// draft sends their words. The screens here are as measured on Codex 0.166.0 (s0 M4, M8).
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { CodexPasteHop } from "../src/adapters/codex-paste-hop.js";
import { composerHoldsMessage, decideStagedAttempt, readCodexComposer } from "../src/domain/seat-messaging/codex-composer.js";
import { messageId, type SeatMessage } from "../src/domain/seat-messaging/ports.js";
import { HcError, HcUnavailableError } from "../src/adapters/hc-client.js";

const MARKER = "[openrig-msg m-1:0123456789abcdef0123]";
const SHORT = `Reply with TWO\n${MARKER}`;
const LONG = `${"x".repeat(1571)}\n${MARKER}`;
const FOOTER = "  GPT-6-Luna low · /work/cx1 · Reply with ONE\n  ? for shortcuts";
const screen = (composer: string) => `› Reply with ONE\n  [openrig-msg old:0123456789abcdef0123]\n• ONE\n\n${composer}\n\n${FOOTER}\n`;
const EMPTY = screen("› Ask Codex to do anything");

describe("reading the composer", () => {
  it("uzux: the captured 200-line read without the model footer is an empty composer", () => {
    const capture = readFileSync(new URL("./fixtures/codex-screen200-uzux.txt", import.meta.url), "utf8");
    expect(readCodexComposer(capture)).toEqual({ kind: "empty" });
  });
  it("uzux control: the paired ordinary read is an empty composer", () => {
    const capture = readFileSync(new URL("./fixtures/codex-screen-plain-uzux.txt", import.meta.url), "utf8");
    expect(readCodexComposer(capture)).toEqual({ kind: "empty" });
  });
  it.each([
    ["an immediate shortcut-shaped continuation", "› Ask Codex to do anything\n  ? for shortcuts\n"],
    ["a shortcut-shaped line followed by draft text", "› Ask Codex to do anything\n\n  ? for shortcuts\n  my draft\n"],
    ["a shortcut-shaped line followed by another block", "› Ask Codex to do anything\n\n  ? for shortcuts\n\n  more of my draft\n"],
    ["a shortcut-shaped line with extra text", "› Ask Codex to do anything\n\n  ? for shortcuts and my draft\n"],
  ])("uzux control: %s stays unreadable", (_label, capture) => {
    expect(readCodexComposer(capture)).toEqual({ kind: "unreadable" });
  });
  it("the placeholder is empty, whatever the history above it", () => {
    expect(readCodexComposer(EMPTY)).toEqual({ kind: "empty" });
  });
  it("accepts the sanitized real empty Codex 0.166.0 layout", () => {
    const capture = readFileSync(new URL("./fixtures/codex-empty-80-09uy.txt", import.meta.url), "utf8");
    expect(readCodexComposer(capture)).toEqual({ kind: "empty" });
  });
  it("holds an immediate footer-shaped continuation as ambiguous", () => {
    expect(readCodexComposer(`› Ask Codex to do anything\n${FOOTER}\n`)).toEqual({ kind: "unreadable" });
  });
  it("a staged message, its lines down to the footer, not the history's", () => {
    expect(readCodexComposer(screen(`› Reply with TWO\n  ${MARKER}`))).toMatchObject({ kind: "text", lines: ["Reply with TWO", MARKER] });
  });
  it("a footer directly under the composer is not the message", () => {
    expect(readCodexComposer(`› half a thought\n${FOOTER}\n`)).toMatchObject({ kind: "text", lines: ["half a thought"] });
  });
  it("no prompt line is unreadable, never empty", () => {
    expect(readCodexComposer("Welcome to Codex\n")).toEqual({ kind: "unreadable" });
  });
  it("a bare prompt is empty", () => {
    expect(readCodexComposer(`›\n\n${FOOTER}\n`)).toEqual({ kind: "empty" });
  });
});

describe("what is staged", () => {
  it("a long paste shows only a length, which a person's paste could match: it is not proof", () => {
    expect(LONG.length).toBe(1610);
    expect(composerHoldsMessage(["[Pasted Content 1610 chars]"], LONG)).toBe(false);
  });
  it("another paste of another length is not this message", () => {
    expect(composerHoldsMessage(["[Pasted Content 1611 chars]"], LONG)).toBe(false);
  });
  it("two collapsed pastes are not one message", () => {
    expect(composerHoldsMessage(["[Pasted Content 1610 chars]", "[Pasted Content 1610 chars]"], LONG)).toBe(false);
  });
  it("a draft holding the marker text mid-line is not a staged copy", () => {
    expect(composerHoldsMessage([`look at ${MARKER} here`], SHORT)).toBe(false);
    expect(composerHoldsMessage(["look at", MARKER.slice(0, 20), MARKER.slice(20), "here"], SHORT)).toBe(true);  // wrapped across whole lines
    expect(composerHoldsMessage([`look at ${MARKER.slice(0, 20)}`, MARKER.slice(20)], SHORT)).toBe(false);
  });
  it("another message's marker is not this one", () => {
    expect(composerHoldsMessage(["hello", "[openrig-msg m-2:0123456789abcdef0123]"], SHORT)).toBe(false);
  });
  it("a body with no marker is matched by nothing visible", () => {
    expect(composerHoldsMessage(["hello"], "hello")).toBe(false);
  });
  it("decides paste on empty, Enter only on this message, hold on a draft or an unreadable screen", () => {
    expect(decideStagedAttempt({ kind: "empty" }, SHORT)).toBe("paste");
    expect(decideStagedAttempt({ kind: "text", lines: ["Reply with TWO", MARKER], below: ["Reply with TWO", MARKER] }, SHORT)).toBe("enter_only");
    expect(decideStagedAttempt({ kind: "text", lines: ["my draft"], below: ["my draft"] }, SHORT)).toBe("draft");
    expect(decideStagedAttempt({ kind: "unreadable" }, SHORT)).toBe("unreadable");
  });
});

function hop(opts: { status?: string | null; state?: string; composer?: string; sent?: { ok: true } | { ok: false; code: string; message: string }; get?: Error }) {
  const calls: string[] = [];
  const client = { call: <T,>(method: string): Promise<T> => {
    if (opts.get) return Promise.reject(opts.get);
    const reply = method === "terminal.get"
      ? { state: opts.state ?? "live", cols: 80, status: opts.status === null ? null : { state: opts.status ?? "idle" } }
      : { text: opts.composer === undefined ? EMPTY : screen(opts.composer) };
    return Promise.resolve(reply as T);
  } };
  const sent = opts.sent ?? { ok: true as const };
  return { calls, hop: new CodexPasteHop(client, {
    submitText: (_seat, text) => { calls.push(`paste:${String(text.length)}`); return Promise.resolve(sent); },
    sendKeys: (_seat, keys) => { calls.push(`keys:${keys.join("+")}`); return Promise.resolve(sent); },
  }) };
}
const message = (body: string): SeatMessage => ({ ids: [messageId("m-1")], seat: "dev@rig", body, messageClass: "content", lane: 2 });

describe("one attempt", () => {
  it("uzux: a captured shortcut-only footer reaches the seat through the Codex hop", async () => {
    const capture = readFileSync(new URL("./fixtures/codex-screen200-uzux.txt", import.meta.url), "utf8");
    const sent: string[] = [];
    const client = { call: <T,>(method: string): Promise<T> => Promise.resolve((method === "terminal.get"
      ? { state: "live", cols: 200, status: { state: "idle" } } : { text: capture }) as T) };
    const candidate = new CodexPasteHop(client, {
      submitText: (_seat, text) => { sent.push(text); return Promise.resolve({ ok: true as const }); },
      sendKeys: () => { throw new Error("unexpected Enter-only path"); },
    });
    await expect(candidate.attempt(message(SHORT))).resolves.toEqual({ kind: "sent" });
    expect(sent).toEqual([SHORT]);
  });
  it("an empty composer gets the paste and the Enter, one call", async () => {
    const h = hop({});
    await expect(h.hop.attempt(message(SHORT))).resolves.toEqual({ kind: "sent" });
    expect(h.calls).toEqual([`paste:${String(SHORT.length)}`]);
  });
  it("a staged copy showing its marker gets Enter only, and a collapsed one holds", async () => {
    const shown = hop({ composer: `› Reply with TWO\n  ${MARKER}` });
    await expect(shown.hop.attempt(message(SHORT))).resolves.toEqual({ kind: "sent" });
    expect(shown.calls).toEqual(["keys:Enter"]);
    const collapsed = hop({ composer: "› [Pasted Content 1610 chars]", status: "done" });
    await expect(collapsed.hop.attempt(message(LONG))).resolves.toEqual({ kind: "paused", reason: "draft" });
    expect(collapsed.calls).toEqual([]);
  });
  it("a staged message with an unindented marker gets Enter only", async () => {
    const h = hop({ composer: `› Reply with TWO\n${MARKER}` });
    await expect(h.hop.attempt(message(SHORT))).resolves.toEqual({ kind: "sent" });
    expect(h.calls).toEqual(["keys:Enter"]);
  });
  it("a draft holds: nothing typed, nothing pressed", async () => {
    const h = hop({ composer: "› half a thought" });
    await expect(h.hop.attempt(message(SHORT))).resolves.toEqual({ kind: "paused", reason: "draft" });
    expect(h.calls).toEqual([]);
  });
  it.each([["blocked", "blocked"], [null, "busy"], ["starting", "busy"]])("status %s pauses as %s, before any input", async (status, reason) => {
    const h = hop({ status, composer: `› x\n  ${MARKER}` });
    await expect(h.hop.attempt(message(SHORT))).resolves.toEqual({ kind: "paused", reason });
    expect(h.calls).toEqual([]);
  });
  it("a staged copy on a working seat gets Enter only", async () => {
    const h = hop({ status: "working", composer: `› x\n  ${MARKER}` });
    await expect(h.hop.attempt(message(SHORT))).resolves.toEqual({ kind: "sent" });
    expect(h.calls).toEqual(["keys:Enter"]);
  });
  it("a finished terminal, a missing one and an unreachable core all pause as stopped", async () => {
    await expect(hop({ state: "finished" }).hop.attempt(message(SHORT))).resolves.toEqual({ kind: "paused", reason: "seat_stopped" });
    await expect(hop({ get: new HcError("gone", "not_found", 404) }).hop.attempt(message(SHORT))).resolves.toEqual({ kind: "paused", reason: "seat_stopped" });
    await expect(hop({ get: new HcUnavailableError("down") }).hop.attempt(message(SHORT))).resolves.toEqual({ kind: "paused", reason: "seat_stopped" });
  });
  it("hc's own refusal on a dialog pauses, any other is refused", async () => {
    await expect(hop({ sent: { ok: false, code: "seat_blocked", message: "m" } }).hop.attempt(message(SHORT))).resolves.toEqual({ kind: "paused", reason: "blocked" });
    await expect(hop({ sent: { ok: false, code: "other", message: "m" } }).hop.attempt(message(SHORT))).resolves.toEqual({ kind: "refused", reason: "other" });
  });
});

// workspaces-b0jr: a Codex turn that a content-safety block ended reports hc status `error` (hc 0.1.22: a turn ends done, blocked or error) and
// leaves the seat at its prompt. Read as busy, every queued message waited behind it for hours (verify-qa@eztrack, 2026-11-27).
describe("b0jr: a turn that ended in an error leaves the seat at rest", () => {
  function recorded(composer?: string, wholeScreen?: string) {
    const typed: { length: number; ifStatus: string | undefined }[] = [];
    const client = { call: <T,>(method: string): Promise<T> => Promise.resolve((method === "terminal.get"
      ? { state: "live", cols: 80, status: { state: "error" } }
      : { text: wholeScreen ?? (composer === undefined ? EMPTY : screen(composer)) }) as T) };
    const hopped = new CodexPasteHop(client, {
      submitText: (_seat, text, options) => { typed.push({ length: text.length, ifStatus: options?.ifStatus }); return Promise.resolve({ ok: true as const }); },
      sendKeys: () => Promise.resolve({ ok: true as const }),
    });
    return { typed, hopped };
  }
  it("E1: a routine message goes to an empty composer, pasted with Enter, on no status condition", async () => {
    const h = recorded();
    await expect(h.hopped.attempt(message(SHORT))).resolves.toEqual({ kind: "sent" });
    expect(h.typed).toEqual([{ length: SHORT.length, ifStatus: undefined }]);
  });
  it("E2: an urgent message goes the same way: the seat is not working, so there is no turn to steer into", async () => {
    const h = recorded();
    await expect(h.hopped.attempt({ ...message(SHORT), urgency: "urgent" })).resolves.toEqual({ kind: "sent" });
    expect(h.typed).toEqual([{ length: SHORT.length, ifStatus: undefined }]);
  });
  it("E3: the draft and unreadable guards still hold", async () => {
    const draft = recorded("› half a thought");
    await expect(draft.hopped.attempt(message(SHORT))).resolves.toEqual({ kind: "paused", reason: "draft" });
    const unreadable = recorded(undefined, "Welcome to Codex\n");
    await expect(unreadable.hopped.attempt(message(SHORT))).resolves.toEqual({ kind: "paused", reason: "screen_unreadable" });
    expect([...draft.typed, ...unreadable.typed]).toEqual([]);
  });
});

// workspaces-09uy F1 (verify-qa4, 9613fc982): a draft whose first line is the placeholder sentence, then a blank line, then more text, read as
// empty and was pasted over. Codex's empty layout is the placeholder, blank lines, then the footer (a ` · ` line); any other first line below
// the blanks is draft text, so the composer is not empty. (A draft whose text is the empty layout itself cannot be told from it: ruling 4.)
describe("09uy F1: draft text below a blank line after the placeholder", () => {
  const PLACEHOLDER = "› Ask Codex to do anything";
  it.each([
    ["an indented blank line, then indented text", `${PLACEHOLDER}\n  \n  the rest of my draft\n\n${FOOTER}\n`],
    ["a bare blank line, then indented text", `${PLACEHOLDER}\n\n  the rest of my draft\n\n${FOOTER}\n`],
    ["a blank line, then unindented text", `${PLACEHOLDER}\n\nthe rest of my draft\n`],
    ["a blank line, then text, at the screen's end", `${PLACEHOLDER}\n\n  more\n`],
    // F1b (verify-qa4 re-review, ecd69d9ad): a draft line holding " · " read as the footer. The empty layout is ONE block under the
    // placeholder, starting with the footer's " · " line; a second block below a blank line means the first one is draft text.
    ["a draft line holding \" · \", a blank line, then the footer", `${PLACEHOLDER}\n\n  my draft · a note\n\n${FOOTER}\n`],
    ["two draft lines, the first holding \" · \", then the footer", `${PLACEHOLDER}\n\n  draft · x\n  more of my draft\n\n${FOOTER}\n`],
  ])("%s is not empty", (_label, text) => {
    expect(readCodexComposer(text)).toEqual({ kind: "unreadable" });
  });
  it.each([
    ["the real layout with whitespace on the blank line and after the placeholder", `${PLACEHOLDER}   \n    \n${FOOTER}\n`],
    ["two blank lines before the footer", `${PLACEHOLDER}\n\n\n${FOOTER}\n`],
    ["the placeholder alone", `${PLACEHOLDER}\n`],
    ["the placeholder and blank lines only", `${PLACEHOLDER}\n\n  \n`],
    ["a footer of two lines (one block)", `${PLACEHOLDER}\n\n  GPT-6-Luna low · /work\n  ? for shortcuts\n`],
  ])("control: %s is still empty", (_label, text) => {
    expect(readCodexComposer(text)).toEqual({ kind: "empty" });
  });
  it("the hop types nothing into a draft whose line holds \" · \" above the footer", async () => {
    const h = hop({ composer: `${PLACEHOLDER}\n\n  my draft · a note` });
    await expect(h.hop.attempt(message(SHORT))).resolves.toEqual({ kind: "paused", reason: "screen_unreadable" });
    expect(h.calls).toEqual([]);
  });
  it("the hop types nothing into that draft", async () => {
    const h = hop({ composer: `${PLACEHOLDER}\n  \n  the rest of my draft` });
    await expect(h.hop.attempt(message(SHORT))).resolves.toEqual({ kind: "paused", reason: "screen_unreadable" });
    expect(h.calls).toEqual([]);
  });
});

// Captured with rig capture --host stu verify-qa@eztrack, 2026-11-28; the capture has maximum displayed line width two and no visible composer; cols is supplied by the fake hc terminal.
describe("r8w6: the unreadable narrow pane names its width without typing", () => {
  const captured = readFileSync(new URL("./fixtures/codex-narrow-r8w6.txt", import.meta.url), "utf8");
  it.each([2, 3])("reports the terminal width %i and does not paste into the unseen composer", async (cols) => {
    const calls: string[] = [];
    const logs: string[] = [];
    const client = { call: <T,>(method: string): Promise<T> => Promise.resolve((method === "terminal.get"
      ? { state: "live", status: { state: "idle" }, cols }
      : { text: captured }) as T) };
    const h = new CodexPasteHop(client, {
      submitText: () => { calls.push("paste"); return Promise.resolve({ ok: true as const }); },
      sendKeys: () => { calls.push("enter"); return Promise.resolve({ ok: true as const }); },
    }, (line) => logs.push(line));
    await expect(h.attempt(message(SHORT))).resolves.toEqual({ kind: "paused", reason: "screen_unreadable" });
    expect(calls).toEqual([]);
    expect(logs).toEqual([`codex-paste-hop: dev@rig screen_unreadable: pane ${String(cols)} columns wide`]);
  });
  it.each([2, 26, 27])("does not paste over an unindented draft at %i columns", async (cols) => {
    const calls: string[] = [];
    const client = { call: <T,>(method: string): Promise<T> => Promise.resolve((method === "terminal.get"
      ? { state: "live", status: { state: "idle" }, cols }
      : { text: "›\nx\n" }) as T) };
    const h = new CodexPasteHop(client, {
      submitText: () => { calls.push("paste"); return Promise.resolve({ ok: true as const }); },
      sendKeys: () => { calls.push("enter"); return Promise.resolve({ ok: true as const }); },
    });
    const result = await h.attempt(message(SHORT));
    expect(calls).toEqual([]);
    expect(result.kind).toBe("paused");
  });
  it("logs the width when a readable-width composer is unreadable", async () => {
    const calls: string[] = [];
    const logs: string[] = [];
    const client = { call: <T,>(method: string): Promise<T> => Promise.resolve((method === "terminal.get"
      ? { state: "live", status: { state: "idle" }, cols: 27 }
      : { text: "›\nx\n" }) as T) };
    const h = new CodexPasteHop(client, {
      submitText: () => { calls.push("paste"); return Promise.resolve({ ok: true as const }); },
      sendKeys: () => { calls.push("enter"); return Promise.resolve({ ok: true as const }); },
    }, (line) => logs.push(line));
    await expect(h.attempt(message(SHORT))).resolves.toEqual({ kind: "paused", reason: "screen_unreadable" });
    expect(calls).toEqual([]);
    expect(logs).toEqual(["codex-paste-hop: dev@rig screen_unreadable: pane 27 columns wide"]);
  });
  it.each([[26, "paused"], [27, "sent"]] as const)("the full empty prompt fits only at %i columns (%s)", async (cols, expected) => {
    const calls: string[] = [];
    const client = { call: <T,>(method: string): Promise<T> => Promise.resolve((method === "terminal.get"
      ? { state: "live", status: { state: "idle" }, cols }
      : { text: "› Ask Codex to do anything\n" }) as T) };
    const h = new CodexPasteHop(client, {
      submitText: () => { calls.push("paste"); return Promise.resolve({ ok: true as const }); },
      sendKeys: () => { calls.push("enter"); return Promise.resolve({ ok: true as const }); },
    }, () => { return; });
    expect((await h.attempt(message(SHORT))).kind).toBe(expected);
    expect(calls).toEqual(expected === "sent" ? ["paste"] : []);
  });

  it.each([undefined, 0, -1])("does not type when the pane width is unavailable (%s)", async (cols) => {
    const calls: string[] = [];
    const logs: string[] = [];
    const client = { call: <T,>(method: string): Promise<T> => Promise.resolve((method === "terminal.get"
      ? { state: "live", status: { state: "idle" }, cols }
      : { text: "› Ask Codex to do anything\n" }) as T) };
    const h = new CodexPasteHop(client, {
      submitText: () => { calls.push("paste"); return Promise.resolve({ ok: true as const }); },
      sendKeys: () => { calls.push("enter"); return Promise.resolve({ ok: true as const }); },
    }, (line) => logs.push(line));
    expect(await h.attempt(message(SHORT))).toEqual({ kind: "paused", reason: "screen_unreadable" });
    expect(calls).toEqual([]);
    expect(logs).toEqual(["codex-paste-hop: dev@rig screen_unreadable: pane width unknown"]);
  });
  it.each([[25, "paused"], [26, "paused"], [27, "sent"]] as const)("real empty screen at %i columns is %s", async (cols, expected) => {
    const captured = readFileSync(new URL(`./fixtures/codex-empty-${String(cols)}-r8w6.txt`, import.meta.url), "utf8");
    const calls: string[] = [];
    const logs: string[] = [];
    const client = { call: <T,>(method: string): Promise<T> => Promise.resolve((method === "terminal.get"
      ? { state: "live", status: { state: "idle" }, cols }
      : { text: captured }) as T) };
    const h = new CodexPasteHop(client, {
      submitText: () => { calls.push("paste"); return Promise.resolve({ ok: true as const }); },
      sendKeys: () => { calls.push("enter"); return Promise.resolve({ ok: true as const }); },
    }, (line) => logs.push(line));
    const result = await h.attempt(message(SHORT));
    if (expected === "paused") {
      expect(result).toEqual({ kind: "paused", reason: "screen_unreadable" });
      expect(calls).toEqual([]);
      expect(logs).toEqual([`codex-paste-hop: dev@rig screen_unreadable: pane ${String(cols)} columns wide`]);
    } else {
      expect(result).toEqual({ kind: "sent" });
      expect(calls).toEqual(["paste"]);
      expect(logs).toEqual([]);
    }
  });

  it.each(["  x", "  draft · x"])("holds a possible draft immediately following the placeholder: %s", async (draft) => {
    const calls: string[] = [];
    const client = { call: <T,>(method: string): Promise<T> => Promise.resolve((method === "terminal.get"
      ? { state: "live", status: { state: "idle" }, cols: 80 }
      : { text: `› Ask Codex to do anything\n${draft}\n\n` }) as T) };
    const h = new CodexPasteHop(client, {
      submitText: () => { calls.push("paste"); return Promise.resolve({ ok: true as const }); },
      sendKeys: () => { calls.push("enter"); return Promise.resolve({ ok: true as const }); },
    }, () => { return; });
    const result = await h.attempt(message(SHORT));
    expect(calls).toEqual([]);
    expect(result).toEqual({ kind: "paused", reason: "screen_unreadable" });
  });

});
