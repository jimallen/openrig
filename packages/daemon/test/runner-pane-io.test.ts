// fixture L0 (fixture-runtime-design-9l Rev 2, "Input framing"; T5, T5b): the shared pane-input editor. The Pi
// default must stay what it was (Ctrl-C submits "/abort", and an ETX inside a paste still interrupts); a fixture
// runner passes `onInterrupt` (Ctrl-C never stops its agent) and `interruptInsidePaste: "content"` (a paste
// is content, ETX included). The pi-runner suite exercises the rest of the editor through the re-export.
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { PassThrough } from "node:stream";
import { createRunnerInput, resolveActivityEndpoint, type RunnerInputOptions } from "../src/adapters/runner-pane-io.js";
import * as piRunner from "../src/adapters/pi-runner.js";

const START = "\u001b[200~";
const END = "\u001b[201~";
const ETX = "\u0003";

function terminal(options?: RunnerInputOptions) {
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false,
    setRawMode: vi.fn(function (this: { isRaw: boolean }, value: boolean) { this.isRaw = value; }) });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
  const blocks: string[] = [];
  let screen = "";
  output.on("data", (chunk) => { screen += chunk.toString(); });
  const editor = createRunnerInput(input as unknown as NodeJS.ReadStream,
    output as unknown as NodeJS.WriteStream, (s) => blocks.push(s), options);
  return { input, output, editor, blocks, screen: () => screen };
}

const FIXTURE: RunnerInputOptions = { label: "fixture-runner", interruptInsidePaste: "content" };

describe("runner-pane-io: createRunnerInput options (fixture L0)", () => {
  beforeEach(() => { vi.stubEnv("TERM", "xterm"); });
  afterEach(() => { vi.unstubAllEnvs(); });
  it("pi-runner re-exports the shared editor and endpoint lookup, not a copy", () => {
    expect(piRunner.createRunnerInput).toBe(createRunnerInput);
    expect(piRunner.MAX_PI_INPUT_BYTES).toBe(1024 * 1024);
  });

  it("a runner's unfinished row is left before the editor redraws: the redraw starts at column 0 of the cursor's row and clears below", () => {
    // A streamed reply sits on the row the cursor is on. The editor's refresh (CHA 1, then ED 0) lands on that row and erases it.
    // The hook runs before the first byte of the paste is handled, so the row is ended first and the refresh finds a fresh row.
    const holder: { out?: PassThrough } = {};
    const t = terminal({ ...FIXTURE, onInterrupt: () => undefined, beforeInput: () => { holder.out!.write("<row-break>"); } });
    holder.out = t.output;
    try {
      t.input.write(START + "pasted" + END);
      expect(t.blocks).toEqual([]);
      // Past the editor's own bracketed-paste switch-on, written when it starts: the break comes first, the draw after it.
      const drawn = t.screen().replace("\u001b[?2004h", "");
      expect(drawn.startsWith("<row-break>"), "the row is ended before anything of the editor's is drawn").toBe(true);
      expect(drawn, "the editor still draws the pasted text").toContain("pasted");
    } finally { t.editor.close(); }
  });

  it("the hook runs before the editor sees each chunk, and a throwing hook does not break the editor", () => {
    const order: string[] = [];
    const t = terminal({ ...FIXTURE, onInterrupt: () => undefined, beforeInput: () => { order.push("hook"); throw new Error("pane bookkeeping"); } });
    try {
      t.input.write("a");
      t.input.write("b\r");
      expect(order).toEqual(["hook", "hook"]);
      expect(t.blocks).toEqual(["ab"]);
    } finally { t.editor.close(); }
  });

  it("T5: with onInterrupt, Ctrl-C clears the line and submits nothing", () => {
    const interrupts = vi.fn();
    const t = terminal({ ...FIXTURE, onInterrupt: interrupts });
    try {
      t.input.write("half typed");
      t.input.write(ETX);
      t.input.write("next\r");
      expect(interrupts).toHaveBeenCalledTimes(1);
      expect(t.blocks).toEqual(["next"]);
      expect(t.screen()).not.toContain("input cleared");
    } finally { t.editor.close(); }
  });

  it("T5 equivalence: the Pi default still prints 'input cleared' and submits /abort", () => {
    const t = terminal();
    try {
      t.input.write("half typed" + ETX + "next\r");
      expect(t.blocks).toEqual(["/abort", "next"]);
      expect(t.screen()).toContain("\n[pi-runner] input cleared\n");
    } finally { t.editor.close(); }
  });

  it("T5b: in content mode an ETX inside a paste is pasted text: one block, byte included", () => {
    const t = terminal({ ...FIXTURE, onInterrupt: () => undefined });
    try {
      t.input.write(START + "one" + ETX + "\nline two" + END + "\r");
      expect(t.blocks).toEqual(["one" + ETX + "\nline two"]);
    } finally { t.editor.close(); }
  });

  it("T5b control: the same paste without ETX is one block in both modes", () => {
    for (const options of [FIXTURE, undefined]) {
      const t = terminal(options);
      try {
        t.input.write(START + "one\nline two" + END + "\r");
        expect(t.blocks).toEqual(["one\nline two"]);
      } finally { t.editor.close(); }
    }
  });

  it("T5b equivalence: the Pi default still treats an ETX inside a paste as Ctrl-C (the measured split)", () => {
    const t = terminal();
    try {
      t.input.write(START + "one" + ETX + "\nline two" + END + "\r");
      expect(t.blocks).toEqual(["/abort", "line two"]);
    } finally { t.editor.close(); }
  });

  it("content mode: an ETX after the paste closes is still Ctrl-C", () => {
    const interrupts = vi.fn();
    const t = terminal({ ...FIXTURE, onInterrupt: interrupts });
    try {
      t.input.write(START + "kept" + END + ETX + "after\r");
      expect(interrupts).toHaveBeenCalledTimes(1);
      expect(t.blocks).toEqual(["after"]);
    } finally { t.editor.close(); }
  });

  it("label: the editor's own lines carry the runner's label", () => {
    const t = terminal({ ...FIXTURE, onInterrupt: () => undefined });
    try {
      t.input.write(START + "x".repeat(1024 * 1024 + 1));
      expect(t.screen()).toContain("[fixture-runner] input rejected");
      expect(t.screen()).not.toContain("[pi-runner]");
    } finally { t.editor.close(); }
  });

  it("resolveActivityEndpoint reads the env URL first, and carries no token (workspaces-06u5 D3)", () => {
    expect(resolveActivityEndpoint({ OPENRIG_URL: "http://100.64.0.5:7433", OPENRIG_ACTIVITY_HOOK_TOKEN: "t0k" }))
      .toEqual({ baseUrl: "http://100.64.0.5:7433" });
    expect(resolveActivityEndpoint({ OPENRIG_HOME: "/nonexistent-fixture-l0", OPENRIG_URL: "http://100.64.0.5:7433" })).toEqual({ baseUrl: "http://100.64.0.5:7433" });
    expect(resolveActivityEndpoint({ OPENRIG_HOME: "/nonexistent-fixture-l0" })).toBeNull();
  });
});
