// workspaces-n7b — Home and End did nothing in a scrolling pane: the decoder swallowed every Home/End encoding as an unsupported
// key (no event at all). They now decode to the exact actions the `top` and `bottom` commands build, in all eight common
// encodings, and the local reading view (which takes keys by name) moves to its first and last entry, or top and bottom.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { decodeInput, resolveKeyAction } from "../src/input.js";
import { parseCommand } from "../src/grammar.js";
import { LocalReadingController } from "../src/local-reading.js";
import { createViewState, emptySnapshot } from "../src/state.js";
import type { InputEvent, Screen } from "../src/types.js";

const TOP = parseCommand("top");
const BOTTOM = parseCommand("bottom");
const HOME = ["\x1b[H", "\x1b[1~", "\x1b[7~", "\x1bOH"];
const END = ["\x1b[F", "\x1b[4~", "\x1b[8~", "\x1bOF"];
const show = (bytes: string) => JSON.stringify(bytes).replace(/\\u001b/g, "ESC");

describe("Home and End decode to the top and bottom commands' actions", () => {
  it("the commands build the extreme content scrolls the reducer clamps", () => {
    expect(TOP).toEqual({ type: "content-scroll", delta: -Number.MAX_SAFE_INTEGER });
    expect(BOTTOM).toEqual({ type: "content-scroll", delta: Number.MAX_SAFE_INTEGER });
  });
  it.each(HOME.map((b) => [show(b), b]))("Home %s is one home key whose action is `top`", (_shown, bytes) => {
    expect(decodeInput(bytes)).toEqual([{ type: "key", key: "home", action: TOP }]);
  });
  it.each(END.map((b) => [show(b), b]))("End %s is one end key whose action is `bottom`", (_shown, bytes) => {
    expect(decodeInput(bytes)).toEqual([{ type: "key", key: "end", action: BOTTOM }]);
  });
  it("the keys around them are unchanged: PgDn still pages, Delete is still swallowed whole, text after End is still text", () => {
    expect(decodeInput("\x1b[6~")).toEqual([{ type: "key", key: "pagedown", action: { type: "content-scroll", delta: 10 } }]);
    expect(decodeInput("\x1b[3~")).toEqual([]);
    expect(decodeInput("\x1b[Fab")).toEqual([{ type: "key", key: "end", action: BOTTOM }, { type: "char", ch: "a" }, { type: "char", ch: "b" }]);
  });
  it("routed through the key resolver, End scrolls a content pane to its last line and Home to its first", () => {
    const snap = emptySnapshot();
    const view = createViewState({ instanceId: "n7b", getSnapshot: () => snap });
    view.dispatch({ type: "layout", contentMaxOffset: 29, contentTargetCount: 0 });
    const screen: Screen = { lines: [], hitMap: [], explorerRows: [], contentTargets: [], contentMaxOffset: 29, explorerWidth: 20 };
    const press = (bytes: string) => {
      const [event] = decodeInput(bytes) as Extract<InputEvent, { type: "key" }>[];
      if (!event) throw new Error(`expected key event for ${JSON.stringify(bytes)}`);
      const action = resolveKeyAction(event, view.get(), screen, 0);
      if (action) view.dispatch(action);
    };
    press("\x1b[F");
    expect(view.get().contentOffset).toBe(29);
    press("\x1b[H");
    expect(view.get().contentOffset).toBe(0);
  });
});

describe("the local reading view takes Home and End", () => {
  const scratch: string[] = [];
  afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });

  it("in a listing, End selects the last entry and Home the first", async () => {
    const root = mkdtempSync(join(tmpdir(), "openrig-n7b-")); scratch.push(root);
    for (const name of ["a.md", "b.md", "c.md", "d.md"]) writeFileSync(join(root, name), name);
    const controller = new LocalReadingController(() => Promise.resolve({ entries: ["a.md", "b.md", "c.md", "d.md"]
      .map((label) => ({ label, root: "fixture", path: label, source: join(root, label), kind: "file" as const })) }), () => { /* noop */ });
    await controller.load({ op: "list", root: "fixture", path: "" });
    await controller.key("end");
    expect(controller.state.selected).toBe(3);
    await controller.key("home");
    expect(controller.state.selected).toBe(0);
  });

  it("in a file, End scrolls to the bottom (the TUI clamps it to the last screen) and Home to the top", async () => {
    const controller = new LocalReadingController(() => Promise.resolve({ content: "one\ntwo\nthree" }), () => { /* noop */ });
    await controller.load({ op: "read", root: "fixture", path: "f.md" });
    await controller.key("pagedown");
    await controller.key("end");
    expect(controller.state.scroll).toBe(Number.MAX_SAFE_INTEGER);
    await controller.key("home");
    expect(controller.state.scroll).toBe(0);
  });
});
