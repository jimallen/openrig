// @vitest-environment jsdom

// A terminal on herdr-core has no fixed geometry: the daemon tells the socket its size as one whole JSON text frame
// ({"type":"size","cols":N,"rows":M}, terminal-ws.ts terminalSizeFrame, restated here), and FocusedTerminal draws at that size.
// Anything else is terminal output and is written to the xterm as it came.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, act } from "@testing-library/react";


const instances: MockWS[] = [];

class MockWS {
  public url: string;
  readyState = 1;
  onopen: ((evt?: unknown) => void) | null = null;
  onclose: ((evt: { code: number; reason: string }) => void) | null = null;
  onmessage: ((evt: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    this.url = url;
    instances.push(this);
    setTimeout(() => this.onopen?.(), 0);
  }
  send() { /* noop */ }
  close() { this.readyState = 3; }
  static OPEN = 1;
}
vi.stubGlobal("WebSocket", MockWS);

const { MockTerminal, terminals } = vi.hoisted(() => {
  const terminals: MockTerminal[] = [];
  class MockTerminal {
    written: string[] = [];
    resizes: [number, number][] = [];
    options: Record<string, unknown> & Partial<Record<"cols" | "rows" | "fontSize", unknown>>;
    child: HTMLElement | null = null;
    constructor(options: Record<string, unknown>) {
      this.options = { fontSize: 12, ...options };
      terminals.push(this);
    }
    open(el: HTMLElement) { this.child = document.createElement("div"); el.appendChild(this.child); }
    write(data: string) { this.written.push(data); }
    resize(cols: number, rows: number) { this.resizes.push([cols, rows]); }
    onData() { /* noop */ }
    focus() { /* noop */ }
    scrollToBottom() { /* noop */ }
    attachCustomWheelEventHandler() { /* noop */ }
    dispose() { this.child?.remove(); this.child = null; }
  }
  return { MockTerminal, terminals };
});
vi.mock("@xterm/xterm", () => ({ Terminal: class extends MockTerminal {} }));

import { FocusedTerminal, MAX_TERMINAL_CELLS, parseTerminalSizeFrame } from "../src/components/terminal/FocusedTerminal.js";

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

async function mount() {
  render(<FocusedTerminal sessionName="dev-a@rig" />);
  await act(async () => { await vi.runOnlyPendingTimersAsync(); });
  const ws = must(instances[0], "WebSocket instance");
  const term = must(terminals[0], "Terminal instance");
  const deliver = (data: unknown) => act(() => { ws.onmessage?.({ data });  return Promise.resolve(); });
  return { ws, term, deliver };
}

describe("parseTerminalSizeFrame", () => {
  it("reads the whole frame the daemon sends", () => {
    expect(parseTerminalSizeFrame('{"type":"size","cols":200,"rows":120}')).toEqual({ cols: 200, rows: 120 });
    expect(parseTerminalSizeFrame('{"type":"size","cols":90,"rows":27}')).toEqual({ cols: 90, rows: 27 });
  });
  it.each([
    ["terminal output", "hello world\r\n"],
    ["JSON of another type", '{"type":"keys","cols":10,"rows":10}'],
    ["a size frame with a missing dimension", '{"type":"size","cols":10}'],
    ["a fractional dimension", '{"type":"size","cols":10.5,"rows":10}'],
    ["a string dimension", '{"type":"size","cols":"10","rows":10}'],
    ["a zero dimension", '{"type":"size","cols":0,"rows":10}'],
    ["a negative dimension", '{"type":"size","cols":10,"rows":-1}'],
    ["an absurd grid", `{"type":"size","cols":${String(MAX_TERMINAL_CELLS + 1)},"rows":10}`],
    ["output that begins like the frame but is cut off", '{"type":"size","cols":10,"ro'],
    ["output that merely contains the frame", 'x{"type":"size","cols":10,"rows":10}'],
  ])("takes %s for output", (_what, data) => {
    expect(parseTerminalSizeFrame(data)).toBeNull();
  });
  it("accepts the largest grid it allows", () => {
    expect(parseTerminalSizeFrame(`{"type":"size","cols":${String(MAX_TERMINAL_CELLS)},"rows":${String(MAX_TERMINAL_CELLS)}}`)).toEqual({ cols: MAX_TERMINAL_CELLS, rows: MAX_TERMINAL_CELLS });
  });
});

describe("FocusedTerminal follows the terminal's size", () => {
  beforeEach(() => { vi.useFakeTimers(); instances.length = 0; terminals.length = 0; });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it("starts at 90x27, as the tmux host pins it", async () => {
    const { term } = await mount();
    expect(term.options.cols).toBe(90);
    expect(term.options.rows).toBe(27);
    expect(term.resizes).toEqual([]);
  });

  it("resizes the xterm to a size frame, and does not write the frame as output", async () => {
    const { term, deliver } = await mount();
    await deliver('{"type":"size","cols":200,"rows":120}');
    expect(term.resizes).toEqual([[200, 120]]);
    expect(term.written).toEqual([]);
  });

  it("follows each change of size, in order", async () => {
    const { term, deliver } = await mount();
    await deliver('{"type":"size","cols":200,"rows":120}');
    await deliver("prompt $ ");
    await deliver('{"type":"size","cols":100,"rows":30}');
    expect(term.resizes).toEqual([[200, 120], [100, 30]]);
    expect(term.written).toEqual(["prompt $ "]);
  });

  it("writes terminal output as it came, and never resizes for it", async () => {
    const { term, deliver } = await mount();
    await deliver("hello\r\n");
    await deliver('{"type":"keys","cols":10,"rows":10}');
    await deliver('{"type":"size","cols":0,"rows":10}');
    expect(term.resizes).toEqual([]);
    expect(term.written).toEqual(["hello\r\n", '{"type":"keys","cols":10,"rows":10}', '{"type":"size","cols":0,"rows":10}']);
  });
});

// In "width" fit the xterm's font scales to the wrapper from its natural size, measured at 90x27. A terminal of another grid has
// another natural size: the font follows it, or the grid would be drawn too big or too small for its box.
describe("FocusedTerminal font fit follows the grid", () => {
  const sizes = { clientWidth: 0, clientHeight: 0, offsetWidth: 0, offsetHeight: 0 };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
    instances.length = 0; terminals.length = 0;
    // jsdom lays nothing out: the wrapper is 450 px wide, the 90x27 xterm 900 x 500 px at the base font (12).
    Object.assign(sizes, { clientWidth: 450, clientHeight: 250, offsetWidth: 900, offsetHeight: 500 });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => sizes.clientWidth });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => sizes.clientHeight });
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => sizes.offsetWidth });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => sizes.offsetHeight });
  });
  afterEach(() => {
    cleanup(); vi.useRealTimers();
    for (const key of ["clientWidth", "clientHeight", "offsetWidth", "offsetHeight"]) Reflect.deleteProperty(HTMLElement.prototype, key);
  });

  it("scales the natural size with the grid: half the width at 90 columns is a quarter of it at 180", async () => {
    render(<FocusedTerminal sessionName="dev-a@rig" fit="width" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    const term = must(terminals[0], "Terminal instance");
    const ws = must(instances[0], "WebSocket instance");
    expect(term.options.fontSize).toBe(6);  // 450 / 900 of the base 12
    await act(() => { ws.onmessage?.({ data: '{"type":"size","cols":180,"rows":27}' });  return Promise.resolve(); });
    expect(term.options.fontSize).toBe(3);  // the natural width is now 1800 px
    await act(() => { ws.onmessage?.({ data: '{"type":"size","cols":45,"rows":27}' });  return Promise.resolve(); });
    expect(term.options.fontSize).toBe(12);  // 450 px natural: it fits at the base font, and never upscales in "width"
  });

  it("scales the natural height with the rows, in the mode that fits both axes", async () => {
    render(<FocusedTerminal sessionName="dev-a@rig" fit="contain" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    const term = must(terminals[0], "Terminal instance");
    const ws = must(instances[0], "WebSocket instance");
    expect(term.options.fontSize).toBe(6);  // min(2, 450/900, 250/500) of the base 12
    await act(() => { ws.onmessage?.({ data: '{"type":"size","cols":90,"rows":54}' });  return Promise.resolve(); });
    expect(term.options.fontSize).toBe(3);  // the natural height is now 1000 px: 250/1000
  });
});
