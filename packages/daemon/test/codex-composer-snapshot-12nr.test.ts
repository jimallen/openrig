// workspaces-12nr: the Codex composer is read from one ComposerSnapshot taken through the ComposerScreen port. A core that reports
// no cursor (hc 0.1.22) gives cursor "unavailable", and the text rules decide exactly as before (unit A). The cursor's own rules
// are in codex-composer-cursor-12nr.test.ts (unit B).
import { describe, expect, it } from "vitest";
import { CodexPasteHop } from "../src/adapters/codex-paste-hop.js";
import { HcComposerScreen } from "../src/adapters/hc-composer-screen.js";
import { HcError, HcOutcomeUnknownError, HcUnavailableError } from "../src/adapters/hc-client.js";
import { hcTerminalName } from "../src/adapters/hc-host.js";
import {
  decideStagedAttempt, readCodexComposer, readComposer, type ComposerScreen, type ComposerScreenRead, type ComposerSnapshot,
} from "../src/domain/seat-messaging/codex-composer.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import type { SeatMessage } from "../src/domain/seat-messaging/ports.js";
import { must } from "./helpers/must.js";

const FOOTER = "  gpt-6.1-terra medium · ~/Work/openrig";
const MARKER = "[openrig-msg m-1:0123456789abcdef0123]";
const BODY = `one\n${MARKER}`;
const SCREENS: Record<string, string> = {
  empty: `› Ask Codex to do anything\n\n${FOOTER}\n`,
  bare: `›\n\n${FOOTER}\n`,
  draft: `› half a thought\n\n${FOOTER}\n`,
  staged: `› one\n  ${MARKER}\n\n${FOOTER}\n`,
  continuation: `› Ask Codex to do anything\nmore words\n${FOOTER}\n`,
  none: "Welcome to Codex\n",
};
const snap = (text: string, cursor: ComposerSnapshot["cursor"] = "unavailable"): ComposerSnapshot => ({ lines: text.split("\n"), cursor });

describe("readComposer over a snapshot", () => {
  it.each(Object.keys(SCREENS))("%s: with no cursor, the snapshot reads exactly as the text did", (name) => {
    const text = must(SCREENS[name]);
    expect(readComposer(snap(text))).toEqual(readCodexComposer(text));
  });

  it("the decisions are the text rules' own: paste, enter_only, draft, unreadable", () => {
    const decide = (name: string) => decideStagedAttempt(readComposer(snap(must(SCREENS[name]))), BODY);
    expect(["empty", "bare", "staged", "draft", "continuation", "none"].map(decide))
      .toEqual(["paste", "paste", "enter_only", "draft", "unreadable", "unreadable"]);
  });

  it("a staged body whose prompt line is above the screen keeps it: the snapshot carries the history", () => {
    const history = ["old output", "› one", ...Array.from({ length: 30 }, (_, i) => `  line ${String(i)}`)];
    const text = [...history, `  ${MARKER}`, "", FOOTER, ""].join("\n");
    expect(decideStagedAttempt(readComposer(snap(text)), `one\n${Array.from({ length: 30 }, (_, i) => `line ${String(i)}`).join("\n")}\n${MARKER}`))
      .toBe("enter_only");
  });

});

describe("HcComposerScreen", () => {
  const client = (answer: (method: string, params: unknown) => Promise<unknown>) => {
    const calls: { method: string; params: unknown }[] = [];
    return { calls, impl: { call: <T,>(method: string, params?: unknown): Promise<T> => { calls.push({ method, params }); return answer(method, params) as Promise<T>; } } };
  };

  it("one terminal.read of the screen and 200 lines of history, cursor unavailable", async () => {
    const c = client(() => Promise.resolve({ text: SCREENS["staged"], complete: true, how: "history", why: null }));
    await expect(new HcComposerScreen(c.impl).read("dev@rig")).resolves.toEqual({ kind: "read", snapshot: snap(must(SCREENS["staged"])) });
    expect(c.calls).toEqual([{ method: "terminal.read", params: { terminal: hcTerminalName("dev@rig"), lines: 200 } }]);
  });

  it("every line of the answer reaches the snapshot: a prompt line above the screen is kept", async () => {
    const text = ["› one", ...Array.from({ length: 60 }, (_, i) => `  line ${String(i)}`), `  ${MARKER}`, "", FOOTER, ""].join("\n");
    const c = client(() => Promise.resolve({ text, complete: true, how: "history", why: null }));
    await expect(new HcComposerScreen(c.impl).read("dev@rig")).resolves.toEqual({ kind: "read", snapshot: snap(text) });
  });

  it("hc's cursor reaches the snapshot as it was read, with the text", async () => {
    const c = client(() => Promise.resolve({ text: SCREENS["empty"], complete: true, how: "history", cursor: { line: 3, col: 26, visible: false } }));
    await expect(new HcComposerScreen(c.impl).read("dev@rig"))
      .resolves.toEqual({ kind: "read", snapshot: snap(must(SCREENS["empty"]), { line: 3, col: 26, visible: false }) });
  });

  it.each([
    ["absent (hc 0.1.22)", undefined],
    ["null", null],
    ["the old screen-row shape", { row: 0, col: 2 }],
    ["a negative line", { line: -1, col: 2, visible: true }],
    ["a fractional col", { line: 0, col: 2.5, visible: true }],
    ["a string col", { line: 0, col: "2", visible: true }],
    ["no visible flag", { line: 0, col: 2 }],
  ])("a cursor that is %s is unavailable", async (_name, cursor) => {
    const c = client(() => Promise.resolve({ text: SCREENS["empty"], complete: true, how: "history", cursor }));
    const read = await new HcComposerScreen(c.impl).read("dev@rig");
    expect(read.kind === "read" ? read.snapshot.cursor : null).toBe("unavailable");
  });

  it.each([
    ["not_found", new HcError("gone", "not_found", -32000)],
    ["unavailable", new HcUnavailableError("down")],
    ["outcome unknown", new HcOutcomeUnknownError("lost", "terminal.read")],
  ])("%s: the screen is unavailable", async (_name, error) => {
    await expect(new HcComposerScreen(client(() => Promise.reject(error)).impl).read("dev@rig")).resolves.toEqual({ kind: "unavailable" });
  });

  it("any other core error is not swallowed", async () => {
    const error = new HcError("bad", "invalid_params", -32602);
    await expect(new HcComposerScreen(client(() => Promise.reject(error)).impl).read("dev@rig")).rejects.toBe(error);
  });
});

describe("CodexPasteHop takes the composer from its ComposerScreen", () => {
  const message: SeatMessage = { ids: [messageId("m-1")], seat: "dev@rig", body: BODY, messageClass: "content", lane: 2 };
  const run = async (read: ComposerScreenRead) => {
    const typed: string[] = [];
    const client = { call: <T,>(method: string): Promise<T> => {
      if (method !== "terminal.get") throw new Error(`the hop read ${method} itself`);
      return Promise.resolve({ state: "live", cols: 80, status: { state: "idle" } } as T);
    } };
    const screen: ComposerScreen = { read: () => Promise.resolve(read) };
    const hop = new CodexPasteHop(client, {
      submitText: (_seat, text) => { typed.push(`paste:${text}`); return Promise.resolve({ ok: true as const }); },
      sendKeys: (_seat, keys) => { typed.push(`keys:${keys.join("+")}`); return Promise.resolve({ ok: true as const }); },
    }, () => undefined, screen);
    return { result: await hop.attempt(message), typed };
  };

  it("an empty snapshot is pasted, a staged one gets Enter only, a draft holds", async () => {
    await expect(run({ kind: "read", snapshot: snap(must(SCREENS["empty"])) })).resolves.toEqual({ result: { kind: "sent" }, typed: [`paste:${BODY}`] });
    await expect(run({ kind: "read", snapshot: snap(must(SCREENS["staged"])) })).resolves.toEqual({ result: { kind: "sent" }, typed: ["keys:Enter"] });
    await expect(run({ kind: "read", snapshot: snap(must(SCREENS["draft"])) })).resolves.toEqual({ result: { kind: "paused", reason: "draft" }, typed: [] });
  });

  it("an unavailable screen pauses as a stopped seat, and nothing is typed", async () => {
    await expect(run({ kind: "unavailable" })).resolves.toEqual({ result: { kind: "paused", reason: "seat_stopped" }, typed: [] });
  });

  it("the cursor decides through the hop: at the text's start pasted; after a placeholder-like draft held; on the footer unreadable", async () => {
    await expect(run({ kind: "read", snapshot: snap(must(SCREENS["empty"]), { line: 0, col: 2, visible: true }) }))
      .resolves.toEqual({ result: { kind: "sent" }, typed: [`paste:${BODY}`] });
    await expect(run({ kind: "read", snapshot: snap(must(SCREENS["empty"]), { line: 0, col: 26, visible: true }) }))
      .resolves.toEqual({ result: { kind: "paused", reason: "draft" }, typed: [] });
    await expect(run({ kind: "read", snapshot: snap(must(SCREENS["empty"]), { line: 2, col: 3, visible: true }) }))
      .resolves.toEqual({ result: { kind: "paused", reason: "screen_unreadable" }, typed: [] });
  });
});
