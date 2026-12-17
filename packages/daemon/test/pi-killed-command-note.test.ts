// workspaces-tafm: the Pi extension that adds, to a bash result Pi ended by killing the command (its timeout, or an abort), that
// the work the command started may still complete. Its rule (pure), its handler as Pi calls it, and where the runner finds it.
// The whole path, with the real runner and a real Pi turn, is in pi-killed-command-note-real.test.ts.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { piKilledCommandNoteExtensionPath, resolvePiKilledCommandNote } from "../src/adapters/pi-runner.js";
import { must } from "./helpers/must.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const NOTE_FILE = path.join(PACKAGE_DIR, "assets", "plugins", "openrig-core", "pi", "killed-command-note.cjs");

interface ToolResultEvent { toolName?: string; isError?: boolean; content?: unknown; structuredContent?: unknown }
interface Extension {
  (pi: { on: (event: string, handler: (event: ToolResultEvent) => Promise<unknown>) => void }): void;
  killedCommandNote: (event: unknown) => unknown[] | null;
  KILLED_COMMAND_NOTE: string;
}
const extension = createRequire(import.meta.url)(NOTE_FILE) as Extension;
const NOTE = { type: "text", text: extension.KILLED_COMMAND_NOTE };
const text = (t: string) => ({ type: "text", text: t });
const bash = (t: string, isError = true): ToolResultEvent => ({ toolName: "bash", isError, content: [text(t)] });

/** The extension's one handler, registered the way Pi registers it. */
function handler(): (event: ToolResultEvent) => Promise<unknown> {
  const handlers: Record<string, (event: ToolResultEvent) => Promise<unknown>> = {};
  extension({ on: (event, h) => { handlers[event] = h; } });
  expect(Object.keys(handlers)).toEqual(["tool_result"]);
  return must(handlers["tool_result"]);
}

describe("the killed-command note: which results it touches (the rule)", () => {
  it("a bash result Pi ended on its timeout gets the note after its own text, which is kept", () => {
    expect(extension.killedCommandNote(bash("did-step1\n\n\nCommand timed out after 120 seconds")))
      .toEqual([text("did-step1\n\n\nCommand timed out after 120 seconds"), NOTE]);
  });
  it("an aborted bash command gets it too", () => {
    expect(extension.killedCommandNote(bash("partial\n\nCommand aborted"))).toEqual([text("partial\n\nCommand aborted"), NOTE]);
  });
  it("verify-sec: an abort before any shell started gets the note too, and the note does not claim a shell was killed", () => {
    // Pi's bash tool throws "aborted" before spawning when the signal is already aborted; the result text is the status alone.
    expect(extension.killedCommandNote(bash("Command aborted"))).toEqual([text("Command aborted"), NOTE]);
    expect(extension.KILLED_COMMAND_NOTE).toMatch(/^OpenRig: if the shell had started, it was killed at that point/);
    expect(extension.KILLED_COMMAND_NOTE).not.toMatch(/^OpenRig: the shell was killed/);
  });
  it("verify-sec: an ordinary error that happens to end in the same words gets the conditional note, which stays true for it", () => {
    expect(extension.killedCommandNote(bash("spawn sh ENOENT: Command aborted"))).toEqual([text("spawn sh ENOENT: Command aborted"), NOTE]);
    expect(extension.KILLED_COMMAND_NOTE).toContain("if the shell had started");
  });
  it("the note says the work may still run or have completed, and to check before reporting it as not run", () => {
    expect(extension.KILLED_COMMAND_NOTE).toContain("may still be running or may have completed");
    expect(extension.KILLED_COMMAND_NOTE).toContain("before reporting the action as not run");
  });
  it.each([
    ["a command that exited with an error", bash("boom\n\nCommand exited with code 1")],
    ["a command that succeeded", bash("ok", false)],
    ["a successful result that merely prints the words", bash("echo Command timed out after 5 seconds\nCommand timed out after 5 seconds", false)],
    ["another tool's error with the same words", { toolName: "read", isError: true, content: [text("Command timed out after 5 seconds")] }],
    ["the words earlier in the text, not at its end", bash("Command timed out after 5 seconds\nthen it went on")],
    ["no text part", { toolName: "bash", isError: true, content: [{ type: "image", data: "x", mimeType: "image/png" }] }],
    ["content that is not a list", { toolName: "bash", isError: true, content: "Command aborted" }],
    ["no event", null],
  ])("leaves alone %s", (_label, event) => {
    expect(extension.killedCommandNote(event)).toBeNull();
  });
});

describe("the handler as Pi calls it", () => {
  it("returns the content with the note for a killed command, and leaves isError as it was", async () => {
    const out = await handler()(bash("Command timed out after 1 seconds"));
    expect(out).toEqual({ content: [text("Command timed out after 1 seconds"), NOTE] });
  });
  it("keeps structured content when the result carries it (replacing content alone would drop it)", async () => {
    const out = await handler()({ ...bash("Command aborted"), structuredContent: { exit_code: null } });
    expect(out).toEqual({ content: [text("Command aborted"), NOTE], structuredContent: { exit_code: null } });
  });
  it("changes nothing for any other result", async () => {
    expect(await handler()(bash("ok", false))).toBeUndefined();
  });
  it("never throws, whatever the event", async () => {
    const throwing = { toolName: "bash", isError: true, get content(): unknown { throw new Error("hostile getter"); } };
    await expect(handler()(throwing)).resolves.toBeUndefined();
  });
});

describe("where the runner finds it", () => {
  it("points at the plugin asset beside the rig-body guard, and the file is there", () => {
    expect(piKilledCommandNoteExtensionPath()).toBe(NOTE_FILE);
    expect(fs.existsSync(NOTE_FILE)).toBe(true);
    expect(resolvePiKilledCommandNote((f) => fs.existsSync(f))).toEqual({ ok: true, path: NOTE_FILE });
  });
  it("is a dist-relative path too: src/adapters and dist/adapters sit at the same depth", () => {
    expect(piKilledCommandNoteExtensionPath("/pkg/dist/adapters")).toBe("/pkg/assets/plugins/openrig-core/pi/killed-command-note.cjs");
  });
  it("refuses (no path) when the file is absent", () => {
    const r = resolvePiKilledCommandNote(() => false);
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.error).toContain("not starting Pi without it");
  });
});
