// workspaces-6lw1 T2: Claude's composer read from one observer first paint. The fixtures are paints as measured (evidence/6lw1): four from
// stub seats on a private hc 0.1.22 core, and the composer rows of a live Claude seat (exec-cos@openrig, 2026-12-04T12:00:56Z) showing
// its post-turn suggestion, byte for byte except that the screen above the composer is left out and the OSC 7 path is generic.
import { describe, it, expect } from "vitest";
import { HcClaudeComposerStyle, paintScreen, styledComposerOfPaint } from "../src/adapters/hc-claude-composer-style.js";
import { decideClaudeRetry, styledReadIsSuggestionFor } from "../src/domain/seat-messaging/claude-last-hop.js";

const PREAMBLE = "\x18\x1b[!p\x1b[?2026l\x1b[?2004l\x1b[?1049l\x1b[H\x1b[2J\x1b[?25l\x1b[3g\x1b[9G\x1bH\x1b[17G\x1bH";
const RULE = "─".repeat(12);
const stub = (composerRow: string, cursor = "\x1b[6;1H") =>
  `${PREAMBLE}\x1b[Hhello\r\n${RULE}\r\n${composerRow}\r\n${RULE}\r\n  ? for shortcuts${cursor}\x1b[0m\x1b[?9001l`;
const TRY = 'Try \\"fix lint errors\\"';

const FAINT = stub(`❯ \x1b[0m\x1b[2m${TRY}\x1b[0m`);
const INVERSE_FIRST = stub(`❯ \x1b[0m\x1b[7mT\x1b[0m\x1b[2m${TRY.slice(1)}\x1b[0m`);
const PLAIN = stub(`❯ ${TRY}`);
const RGB_TWO = stub(`❯ \x1b[0m\x1b[38;2;2;2;2m${TRY}\x1b[0m`);

const GREY = "\x1b[0m\x1b[38;2;136;136;136m";
const LIVE = `${PREAMBLE}\x1b[Hearlier output\r\n`
  + `${GREY}${"─".repeat(581)} exec-cos@openrig ─\x1b[0m\r\n`
  + "❯\u00a0\x1b[0m\x1b[2mrelease even if load is high\x1b[0m\r\n"
  + `${GREY}${"─".repeat(600)}\x1b[0m\r\n`
  + "  \x1b[0m\x1b[38;2;255;107;128m⏵⏵ bypass permissions on\x1b[0m\r\n"
  + `${" ".repeat(595)}\x1b[0m\x1b[38;2;78;186;101m/rc\x1b[0m\x1b[>4;2m\x1b]7;file://host/work\u0000\x1b\\`
  + "\x1b[66;3H\x1b[0m\x1b[=5;1u\x1b(B\x1b]2;seat\x1b\\\x1b[?9001l\x1b]7501;state=working:app=claude-code\x1b\\";

describe("the paint's composer and whether it is all Claude's faint suggestion", () => {
  it("a live Claude seat's post-turn suggestion is read as a suggestion", () => {
    expect(styledComposerOfPaint(LIVE)).toEqual({ kind: "read", composer: "release even if load is high", suggestion: true });
  });
  it("a faint composer is a suggestion; plain text, or a colour whose value is 2, is not", () => {
    expect(styledComposerOfPaint(FAINT)).toEqual({ kind: "read", composer: 'Try \\"fix lint errors\\"', suggestion: true });
    expect(styledComposerOfPaint(PLAIN)).toEqual({ kind: "read", composer: 'Try \\"fix lint errors\\"', suggestion: false });
    expect(styledComposerOfPaint(RGB_TWO)).toEqual({ kind: "read", composer: 'Try \\"fix lint errors\\"', suggestion: false });
  });
  it("a composer with any cell not faint is not a suggestion (an inverse first cell included)", () => {
    expect(styledComposerOfPaint(INVERSE_FIRST)).toEqual({ kind: "read", composer: 'Try \\"fix lint errors\\"', suggestion: false });
    expect(styledComposerOfPaint(stub(`❯ my \x1b[2mdraft\x1b[0m`))).toMatchObject({ suggestion: false });
  });
  it("a plain whitespace cell inside the composer keeps it a draft; only the one measured separator after the glyph is exempt (R61 F1)", () => {
    // R61 F1: faint "Try", one PLAIN interior space, faint "this" was read as all faint, because the faint check dropped every
    // whitespace cell. Only the separator cell right after the glyph is not composer content; every other cell must be faint.
    expect(styledComposerOfPaint(stub("❯ \x1b[2mTry\x1b[0m \x1b[2mthis\x1b[0m"))).toEqual({ kind: "read", composer: "Try this", suggestion: false });
  });
  it("a plain trailing whitespace cell keeps it a draft (R61 F1)", () => {
    expect(styledComposerOfPaint(stub("❯ \x1b[2mTry this\x1b[0m "))).toEqual({ kind: "read", composer: "Try this", suggestion: false });
  });
  it("a plain leading whitespace cell after the separator keeps it a draft (R61 F1)", () => {
    expect(styledComposerOfPaint(stub("❯  \x1b[2mTry this\x1b[0m"))).toEqual({ kind: "read", composer: "Try this", suggestion: false });
  });
  it("a plain TAB after the glyph is not the measured separator: the composer stays a draft (R61b F1)", () => {
    // Only a plain space (private Claude 2.1.351, N1) and a no-break space (a live seat) were measured as the separator.
    const read = styledComposerOfPaint(stub("❯\t\x1b[2mTry this\x1b[0m"));
    expect(read).toEqual({ kind: "read", composer: "Try this", suggestion: false });
    const composerIsSuggestion = styledReadIsSuggestionFor("Try this", read);
    expect(composerIsSuggestion).toBe(false);
    expect(decideClaudeRetry({
      text: "m", socketEligible: false, nowMs: 0, lastSocketAttemptMs: null, gateSeen: false, atRest: true, composer: "Try this", composerIsSuggestion,
    })).toEqual({ kind: "paused", reason: "draft" });
  });
  it("the measured startup placeholder (private Claude 2.1.351, N1): a plain separator, then every cell faint, spaces included", () => {
    expect(styledComposerOfPaint(stub('\x1b[39m❯ \x1b[2mTry "write a test for <filepath>"\x1b[0m')))
      .toEqual({ kind: "read", composer: 'Try "write a test for <filepath>"', suggestion: true });
  });
  it("an empty composer is no suggestion", () => {
    expect(styledComposerOfPaint(stub("❯ "))).toEqual({ kind: "read", composer: "", suggestion: false });
  });
  it("a faint composer of more than one line is not proven: only the prompt line is read for faintness", () => {
    const paint = `${PREAMBLE}\x1b[H${RULE}\r\n❯ \x1b[2mTry this\x1b[0m\r\n  my own second line\r\n${RULE}\x1b[5;1H\x1b[0m`;
    expect(styledComposerOfPaint(paint)).toEqual({ kind: "read", composer: "Try this\nmy own second line", suggestion: false });
  });
});

describe("a paint not of the measured shape proves nothing", () => {
  it("an unknown sequence in the body, a bare CR or LF, no cursor move, or no composer is unavailable", () => {
    expect(styledComposerOfPaint(stub(`❯ \x1b[2m${TRY}\x1b[K\x1b[0m`))).toEqual({ kind: "unavailable" });
    expect(styledComposerOfPaint(stub(`❯ \x1b[2m${TRY}\x1b[0m\rmine`))).toEqual({ kind: "unavailable" });
    expect(styledComposerOfPaint(stub(`❯ \x1b[2m${TRY}\x1b[0m\nmine`))).toEqual({ kind: "unavailable" });
    expect(styledComposerOfPaint(FAINT.replace("\x1b[6;1H", ""))).toEqual({ kind: "unavailable" });
    expect(styledComposerOfPaint(stub("no prompt here"))).toEqual({ kind: "unavailable" });
  });
  it("the body is the text after the last home before the cursor move, so the preamble's sequences are not in it", () => {
    expect(paintScreen(FAINT)).toBe(`hello\n${RULE}\n❯ \x1b[0m\x1b[2m${TRY}\x1b[0m\n${RULE}\n  ? for shortcuts`);
  });
});

describe("the adapter takes one paint, by seat or by the address a delivery resolved", () => {
  it("reads by seat, or by address when one is given, and an absent paint is unavailable", async () => {
    const asked: string[] = [];
    const style = new HcClaudeComposerStyle({
      snapshot: (seat) => { asked.push(`seat:${seat}`); return Promise.resolve({ paint: Buffer.from(FAINT) }); },
      snapshotAddress: (address) => { asked.push(`address:${address}`); return Promise.resolve(null); },
    });
    expect(await style.read("a@rig")).toMatchObject({ kind: "read", suggestion: true });
    expect(await style.read("a@rig", "w1:p2")).toEqual({ kind: "unavailable" });
    expect(asked).toEqual(["seat:a@rig", "address:w1:p2"]);
  });
});
