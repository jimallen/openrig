import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { classifyPaneActivity, classifyStyledFrame, probeSessionActivity } from "../src/domain/session-transport.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { HcAdapter } from "../src/adapters/hc-adapter.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";

// verify-ops 2026-12-15: Claude 2.1.347 on hc 0.1.23, isolated private core.
// The fixtures preserve the screen paint from the soft reset through its trailing cursor and title metadata;
// the script(1) wrapper and terminal teardown are removed. read.txt is terminal.read's text field.
const fixture = (name: string) => readFileSync(new URL(`./fixtures/7l7ai/${name}`, import.meta.url), "utf8");
const options = { runtime: "claude-code" };

describe("captured Claude composer on hc", () => {
  it("keeps the real typed draft and empty composer distinct", async () => {
    const draft = classifyStyledFrame(await observedPaint(fixture("draft-paint.txt")) ?? "", options);
    expect(classifyPaneActivity(fixture("draft-read.txt"), options)).toMatchObject({ state: "attention", reason: "prompt_draft" });
    expect(draft.asIs).toMatchObject({ state: "attention", reason: "prompt_draft" });
    expect(draft.suggestion).toBeNull();
    expect(classifyStyledFrame(await observedPaint(fixture("empty-paint.txt")) ?? "", options).asIs.state).toBe("agent_idle");
    expect(classifyPaneActivity(fixture("empty-read.txt"), options).state).toBe("agent_idle");
  });

  it("recognizes a constructed faint row with the captured paint shape", async () => {
    const paint = fixture("draft-paint.txt");
    const row = "❯\u00a0x\r\n";
    expect(paint.split(row)).toHaveLength(2);
    const constructed = paint.replace(row, "❯\u00a0\x1b[2mx\x1b[0m\r\n");
    expect(classifyStyledFrame(await observedPaint(constructed) ?? "", options).suggestion).toMatchObject({ state: "agent_idle" });
  });
});

import type { HcAttachHandlers, HcAttachOpener, HcAttachParams, HcAttachment } from "../src/adapters/hc-attach.js";
import { HcCapture } from "../src/adapters/hc-capture.js";
import { styledComposerOfPaint } from "../src/adapters/hc-claude-composer-style.js";
import { FakeHc, terminal } from "./helpers/hc-fake-client.js";
import { SeatStructuralActivityService } from "../src/domain/seat-structural-activity-service.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";

function paintOpener(bytes: Buffer | null) {
  const calls: HcAttachParams[] = [];
  let detached = 0;
  const opener: HcAttachOpener = {
    open(params: HcAttachParams, handlers: HcAttachHandlers): Promise<HcAttachment> {
      calls.push(params);
      if (bytes) queueMicrotask(() => { handlers.onData(bytes); });
      return Promise.resolve({
        terminal: terminal(), observe: true,
        write: () => { throw new Error("observer cannot write"); },
        resize: () => { throw new Error("observer cannot resize"); },
        detach: () => { detached++; return Promise.resolve({ reason: "detached" }); },
      });
    },
  };
  return { opener, calls, detached: () => detached };
}

async function observedPaint(paint: string): Promise<string | null> {
  const source = paintOpener(Buffer.from(paint));
  const capture = new HcCapture(new FakeHc({}), { monotonicClock: nodeMonotonicClock, paintOpener: source.opener, paintTiming: { firstMs: 60, settleMs: 5, maxMs: 50 } });
  return capture.capturePaneContent("t1", 20, { escapeSequences: true });
}

describe("hc styled recheck", () => {
  it.each(["tmux", "hc"] as const)("poll and send agree on the %s adapter for matching faint text", async (kind) => {
    const adapter = kind === "tmux" ? new TmuxAdapter(() => Promise.resolve("")) : new HcAdapter(new FakeHc({}), { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const plain = "● Ready.\n\n❯\u00a0suggested text\n  ⏵⏵ accept edits on (shift+tab to cycle)\n";
    let styled = plain.replace("suggested text", "\x1b[2msuggested text\x1b[0m");
    const capture = kind === "tmux" ? vi.spyOn(adapter, "capturePaneContent") : vi.spyOn(HcCapture.prototype, "capturePaneContent");
    capture.mockImplementation((_pane, _lines, opts) => Promise.resolve(opts?.escapeSequences ? styled : plain));
    vi.spyOn(adapter, "probeSession").mockResolvedValue({ state: "present" });
    const sessionName = mintSessionName("dev@rig");
    try {
      const polled = await new SeatStructuralActivityService(adapter, c1SystemClock).pollSeat(sessionName, undefined, "claude-code");
      const sent = await probeSessionActivity({ clock: systemClock, sessionName, runtime: "claude-code", attachmentType: "tmux", tmuxAdapter: adapter, host: fixedHostEnvironment() });
      expect(polled?.state).toBe("agent_idle");
      expect(sent.state).toBe("idle");
      styled = plain;
      expect((await new SeatStructuralActivityService(adapter, c1SystemClock).pollSeat(sessionName, undefined, "claude-code"))?.state).toBe("attention");
      expect((await probeSessionActivity({ clock: systemClock, sessionName, runtime: "claude-code", attachmentType: "tmux", tmuxAdapter: adapter, host: fixedHostEnvironment() })).state).toBe("needs_input");
    } finally { capture.mockRestore(); }
  });
  it("keeps the real draft and turns a matching constructed faint composer idle through the structural poller", async () => {
    const raw = fixture("draft-paint.txt");
    const plain = fixture("draft-read.txt");
    for (const [paint, state] of [[raw, "attention"], [raw.replace("❯\u00a0x\r\n", "❯\u00a0\x1b[2mx\x1b[0m\r\n"), "agent_idle"]] as const) {
      const source = paintOpener(Buffer.from(paint));
      const capture = new HcCapture(new FakeHc({}), { monotonicClock: nodeMonotonicClock, paintOpener: source.opener, paintTiming: { firstMs: 60, settleMs: 5, maxMs: 50 } });
      const svc = new SeatStructuralActivityService({
        capturePaneContent: () => Promise.resolve(plain),
        captureStyledComposer: () => capture.capturePaneContent("t1", 20, { escapeSequences: true }),
      }, c1SystemClock);
      expect(await svc.pollSeat(mintSessionName("dev@rig"), undefined, "claude-code")).toMatchObject({ state });
    }
  });
  it("takes the captured first paint from an observer and detaches it", async () => {
    const source = paintOpener(Buffer.from(fixture("draft-paint.txt")));
    const capture = new HcCapture(new FakeHc({}), { monotonicClock: nodeMonotonicClock, paintOpener: source.opener, paintTiming: { firstMs: 60, settleMs: 5, maxMs: 50 } });
    const styled = await capture.capturePaneContent("t1", 20, { escapeSequences: true });
    expect(styled).not.toBeNull();
    expect(classifyStyledFrame(styled ?? "", options).asIs).toMatchObject({ state: "attention", reason: "prompt_draft" });
    expect(source.calls).toEqual([expect.objectContaining({ terminal: "t1", observe: true })]);
    expect(source.detached()).toBe(1);
  });

  it.each([
    ["no prompt row", "screen\r\nfooter\r\n"],
    ["cursor movement in composer", "screen\r\n❯\u00a0\x1b[2Dx\r\nfooter\r\n"],
    ["erase in composer", "screen\r\n❯\u00a0\x1b[Kx\r\nfooter\r\n"],
    ["backspace in composer", "screen\r\n❯\u00a0x\by\r\nfooter\r\n"],
    ["cursor before prompt", "❯ older\r\n\x1b[2C❯\u00a0x\r\nfooter\r\n"],
    ["private CSI in composer", "screen\r\n❯\u00a0\x1b[?4;2mx\r\nfooter\r\n"],
    ["cursor moves back to composer and writes", "screen\r\n❯\u00a0\x1b[2mx\x1b[0m\r\nfooter\x1b[1Atyped\r\n"],
    ["cursor moves back to composer and erases", "screen\r\n❯\u00a0\x1b[2mx\x1b[0m\r\nfooter\x1b[1A\x1b[2K"],
    ["reverse index after composer", "screen\r\n❯\u00a0\x1b[2mx\x1b[0m\r\nfooter\x1bM\r\n"],
    ["terminal reset after composer", "screen\r\n❯\u00a0\x1b[2mx\x1b[0m\r\nfooter\x1bc\r\n"],
    ["repeat character after cursor move", "screen\r\n❯\u00a0\x1b[2mx\x1b[0m\r\nfooter\x1b[1A\x1b[3b\r\n"],
    ["alternate screen after composer", "screen\r\n❯\u00a0\x1b[2mx\x1b[0m\r\nfooter\x1b[?1049h\r\n"],
    ["save cursor after composer", "screen\r\n❯\u00a0x\r\nfooter\x1b7\r\n"],
    ["restore cursor after composer", "screen\r\n❯\u00a0x\r\nfooter\x1b8\r\n"],
    ["unterminated composer", "screen\r\n❯\u00a0x"],
  ])("fails closed on %s", async (_case, paint) => {
    const source = paintOpener(Buffer.from(paint));
    const capture = new HcCapture(new FakeHc({}), { monotonicClock: nodeMonotonicClock, paintOpener: source.opener, paintTiming: { firstMs: 60, settleMs: 5, maxMs: 50 } });
    expect(await capture.capturePaneContent("t1", 20, { escapeSequences: true })).toBeNull();
    expect(source.detached()).toBe(1);
  });

  it("fails closed and detaches if no paint arrives", async () => {
    const source = paintOpener(null);
    const capture = new HcCapture(new FakeHc({}), { monotonicClock: nodeMonotonicClock, paintOpener: source.opener, paintTiming: { firstMs: 10, settleMs: 5, maxMs: 50 } });
    expect(await capture.capturePaneContent("t1", 20, { escapeSequences: true })).toBeNull();
    expect(source.detached()).toBe(1);
  });

  it("fails closed on an incomplete UTF-8 character", async () => {
    const source = paintOpener(Buffer.concat([Buffer.from("❯\u00a0"), Buffer.from([0xc3]), Buffer.from("\r\nfooter\r\n")]));
    const capture = new HcCapture(new FakeHc({}), { monotonicClock: nodeMonotonicClock, paintOpener: source.opener, paintTiming: { firstMs: 60, settleMs: 5, maxMs: 50 } });
    expect(await capture.capturePaneContent("t1", 20, { escapeSequences: true })).toBeNull();
  });

  it("fails closed on an oversized paint", async () => {
    const source = paintOpener(Buffer.from(`${"x".repeat(1_000_001)}\r\n❯\u00a0x\r\n`));
    const capture = new HcCapture(new FakeHc({}), { monotonicClock: nodeMonotonicClock, paintOpener: source.opener, paintTiming: { firstMs: 60, settleMs: 5, maxMs: 50 } });
    expect(await capture.capturePaneContent("t1", 20, { escapeSequences: true })).toBeNull();
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(source.detached()).toBe(1);
  });

  it("fails closed when the stream never settles before the maximum", async () => {
    let detached = 0;
    const opener: HcAttachOpener = { open: (_params, handlers) => {
      const interval = setInterval(() => { handlers.onData(Buffer.from("❯\u00a0x\r\n")); }, 5);
      const deadline = setTimeout(() => { clearInterval(interval); }, 500);
      return Promise.resolve({ terminal: terminal(), observe: true, write: () => { return; }, resize: () => { return; },
        detach: () => { clearInterval(interval); clearTimeout(deadline); detached++; return Promise.resolve({ reason: "detached" }); } });
    } };
    const capture = new HcCapture(new FakeHc({}), { monotonicClock: nodeMonotonicClock, paintOpener: opener, paintTiming: { firstMs: 60, settleMs: 30, maxMs: 45 } });
    expect(await capture.capturePaneContent("t1", 20, { escapeSequences: true })).toBeNull();
    expect(detached).toBe(1);
  });

  it("fails closed when the observer stream is unavailable", async () => {
    const opener: HcAttachOpener = { open: () => Promise.reject(new Error("unavailable")) };
    const capture = new HcCapture(new FakeHc({}), { monotonicClock: nodeMonotonicClock, paintOpener: opener, paintTiming: { firstMs: 10, settleMs: 5, maxMs: 50 } });
    expect(await capture.capturePaneContent("t1", 20, { escapeSequences: true })).toBeNull();
  });

  it("fails closed when the stream ends before a complete quiet paint", async () => {
    let detached = 0;
    const opener: HcAttachOpener = { open: (_params, handlers) => {
      setTimeout(() => { handlers.onData(Buffer.from("❯\u00a0\x1b[2mx\x1b[0m\r\n")); handlers.onEnd({ reason: "core_lost" }); }, 1);
      return Promise.resolve({ terminal: terminal(), observe: true, write: () => { return; }, resize: () => { return; }, detach: () => { detached++; return Promise.resolve({ reason: "detached" }); } });
    } };
    const capture = new HcCapture(new FakeHc({}), { monotonicClock: nodeMonotonicClock, paintOpener: opener, paintTiming: { firstMs: 60, settleMs: 5, maxMs: 50 } });
    expect(await capture.capturePaneContent("t1", 20, { escapeSequences: true })).toBeNull();
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(detached).toBe(1);
  });

  it("times out an attach that never completes", async () => {
    const opener: HcAttachOpener = { open: () => new Promise(() => { return; }) };
    const capture = new HcCapture(new FakeHc({}), { monotonicClock: nodeMonotonicClock, paintOpener: opener, paintTiming: { firstMs: 10, settleMs: 5, maxMs: 50 } });
    expect(await capture.capturePaneContent("t1", 20, { escapeSequences: true })).toBeNull();
  });

  it("detaches an observer whose attach resolves after the timeout", async () => {
    let resolveOpen: ((attachment: HcAttachment) => void) | undefined;
    let detached = 0;
    const opener: HcAttachOpener = { open: () => new Promise((resolve) => { resolveOpen = resolve; }) };
    const capture = new HcCapture(new FakeHc({}), { monotonicClock: nodeMonotonicClock, paintOpener: opener, paintTiming: { firstMs: 10, settleMs: 5, maxMs: 50 } });
    expect(await capture.capturePaneContent("t1", 20, { escapeSequences: true })).toBeNull();
    expect(resolveOpen).toBeDefined();
    resolveOpen?.({ terminal: terminal(), observe: true, write: () => { return; }, resize: () => { return; }, detach: () => { detached++; return Promise.resolve({ reason: "detached" }); } });
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(detached).toBe(1);
  });
});

describe("i7zx4: the structural poller keeps a mixed-style composer a draft", () => {
  it("faint words split by a PLAIN space stay attention (a draft) in the structural poll", async () => {
    const plain = "● Ready.\n\n❯\u00a0yes run\n  ⏵⏵ accept edits on (shift+tab to cycle)\n";
    const styled = plain.replace("yes run", "\x1b[2myes\x1b[0m \x1b[2mrun\x1b[0m");
    const svc = new SeatStructuralActivityService({ capturePaneContent: () => Promise.resolve(plain), captureStyledComposer: () => Promise.resolve(styled) }, c1SystemClock);
    expect(await svc.pollSeat(mintSessionName("dev@rig"), undefined, "claude-code")).toMatchObject({ state: "attention" });
  });
});

// workspaces-i29ry, 2026-12-23: a live Claude 2.1.357 seat on hc 0.1.23, one observer first paint and the hc read beside it. Unlike the
// 7l7ai private core, a live seat's paint ends with CSI ?9001l (win32 input mode off) after its cursor move. Everything above the input
// box is masked with x, and the suggestion, seat name and folder are replaced; every escape sequence is as captured.
const live = (name: string) => readFileSync(new URL(`./fixtures/i29ry/${name}`, import.meta.url), "utf8");
const SUGGESTION = "\x1b[2mrun the next check\x1b[0m";
const WIN32_INPUT_OFF = "\x1b[?9001l";

function replaceOnce(text: string, from: string, to: string): string {
  expect(text.split(from)).toHaveLength(2);
  return text.replace(from, () => to);
}

/** What the structural poll (rig ps) and a send each read from one screen, with the paint taken through the real hc capture. */
async function verdicts(plain: string, paint: string): Promise<{ polled: string | undefined; sent: string }> {
  const styled = await observedPaint(paint);
  const adapter = new HcAdapter(new FakeHc({}), { clock: systemClock, monotonicClock: nodeMonotonicClock });
  const capture = vi.spyOn(HcCapture.prototype, "capturePaneContent").mockImplementation((_pane, _lines, opts) => Promise.resolve(opts?.escapeSequences ? styled : plain));
  vi.spyOn(adapter, "probeSession").mockResolvedValue({ state: "present" });
  const sessionName = mintSessionName("dev@rig");
  try {
    const polled = await new SeatStructuralActivityService(adapter, c1SystemClock).pollSeat(sessionName, undefined, "claude-code");
    const sent = await probeSessionActivity({ clock: systemClock, sessionName, runtime: "claude-code", attachmentType: "tmux", tmuxAdapter: adapter, host: fixedHostEnvironment() });
    return { polled: polled?.state, sent: sent.state };
  } finally { capture.mockRestore(); }
}

describe("i29ry: a live seat's own paint", () => {
  // recap/ is the same seat a minute later, with Claude's own recap block just above the input box: the layout reported from stu.
  it.each(["suggestion", "recap"])("an input line that holds only Claude's suggestion reads idle, to the poll and to a send (%s)", async (screen) => {
    expect(await verdicts(live(screen + "/suggestion-read.txt"), live(screen + "/suggestion-paint.txt"))).toEqual({ polled: "agent_idle", sent: "idle" });
  });

  it.each(["suggestion", "recap"])("the same screen with the same words typed still holds messages (%s)", async (screen) => {
    const typed = replaceOnce(live(screen + "/suggestion-paint.txt"), SUGGESTION, "run the next check");
    expect(await observedPaint(typed)).not.toBeNull(); // the paint is read: it is the plain text that says draft
    expect(await verdicts(live(screen + "/suggestion-read.txt"), typed)).toEqual({ polled: "attention", sent: "needs_input" });
  });

  it.each([
    ["win32 input mode on", "\x1b[?9001h"],
    ["the alternate screen off", "\x1b[?1049l"],
    ["a list that holds more than win32 input mode", "\x1b[?9001;1049l"],
    ["a mode whose number only starts the same", "\x1b[?90011l"],
    ["text after the mode, where the cursor was left", `${WIN32_INPUT_OFF}typed`],
    ["an erase after the mode", `${WIN32_INPUT_OFF}\x1b[2K`],
  ])("a trailer with %s proves nothing, so the draft stands", async (_case, trailer) => {
    const paint = replaceOnce(live("suggestion/suggestion-paint.txt"), WIN32_INPUT_OFF, trailer);
    expect(await observedPaint(paint)).toBeNull();
    expect(await verdicts(live("suggestion/suggestion-read.txt"), paint)).toEqual({ polled: "attention", sent: "needs_input" });
  });

  it("the recap screen shows the recap between the output and the input box", () => {
    expect(live("recap/suggestion-read.txt")).toMatch(/\n※ recap: [^\n]+\n\s*\n─+ seat@rig ─\n❯/);
  });

  it.each(["suggestion", "recap"])("the reader that delivery uses before a paste agrees on both (%s)", (screen) => {
    const paint = live(screen + "/suggestion-paint.txt");
    expect(styledComposerOfPaint(paint)).toEqual({ kind: "read", composer: "run the next check", suggestion: true });
    expect(styledComposerOfPaint(replaceOnce(paint, SUGGESTION, "run the next check"))).toEqual({ kind: "read", composer: "run the next check", suggestion: false });
  });

  it("win32 input mode inside the composer row proves nothing", async () => {
    const paint = replaceOnce(live("suggestion/suggestion-paint.txt"), SUGGESTION, `${WIN32_INPUT_OFF}${SUGGESTION}`);
    expect(await observedPaint(paint)).toBeNull();
  });
});
