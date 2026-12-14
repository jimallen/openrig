// workspaces-pocg.2 (2c, verify-sec2's FAIL on group 1): SeatDelivery speaks the domain's verbs, sendMessage and submitInput (build-arch's
// verdict; submitInput since workspaces-43k2.69, which replaced a key-list verb), not the adapter's sendText and sendKeys; the terminal adapter
// translates, and it alone names a key. These rows pin the port's vocabulary, that the domain port file names no adapter, and the translation
// (including that a subclass's override is the one that runs: the hc seat host overrides sendText and sendKeys).

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { TmuxAdapter, type TmuxResult } from "../src/adapters/tmux.js";
import type { SeatDelivery } from "../src/domain/seat-terminal.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const OK: TmuxResult = { ok: true };

describe("the SeatDelivery port speaks the domain's verbs", () => {
  const source = readFileSync(join(SRC, "domain", "seat-terminal.ts"), "utf8");
  const block = source.slice(source.indexOf("export interface SeatDelivery"), source.indexOf("export interface PaneObservation"));

  it("its members are sendMessage and submitInput, and neither adapter verb nor a key appears in the port", () => {
    expect(block).toMatch(/\bsendMessage\(/);
    expect(block).toMatch(/\bsubmitInput\(/);
    expect(block).not.toMatch(/\bsendText\b/);
    expect(block).not.toMatch(/\bsendKeys\b/);
    expect(block).not.toMatch(/\bsendKeystrokes\b/);
    expect(block).not.toMatch(/\bkeys\s*:/);
    expect(block).not.toMatch(/"Enter"|'Enter'/);
    expect(block.length).toBeGreaterThan(200); // positive control: the slice found the interface
  });

  it("the domain port file names no adapter or multiplexer module", () => {
    expect(source).not.toMatch(/adapters\//);
    expect(source).not.toMatch(/tmux\.ts/);
  });
});

describe("the terminal adapter translates the domain's verbs", () => {
  const exec = () => Promise.reject(new Error("the translation must not run a command of its own"));

  it("sendMessage is sendText with the same arguments and the same result", async () => {
    const adapter = new TmuxAdapter(exec);
    const sendText = vi.spyOn(adapter, "sendText").mockResolvedValue(OK);
    const before = () => undefined;
    const delivery: SeatDelivery = adapter;
    await expect(delivery.sendMessage("seat@rig", "hello", before, { bracketed: true })).resolves.toBe(OK);
    expect(sendText).toHaveBeenCalledOnce();
    expect(sendText).toHaveBeenCalledWith("seat@rig", "hello", before, { bracketed: true });
  });

  it("submitInput is sendKeys with the Enter key, then the caller's own arguments, and the same result", async () => {
    const adapter = new TmuxAdapter(exec);
    const sendKeys = vi.spyOn(adapter, "sendKeys").mockResolvedValue(OK);
    const before = () => undefined;
    const delivery: SeatDelivery = adapter;
    await expect(delivery.submitInput("seat@rig")).resolves.toBe(OK);
    await expect(delivery.submitInput("seat@rig", before)).resolves.toBe(OK);
    await expect(delivery.submitInput("seat@rig", before, { blocked: "allow" })).resolves.toBe(OK);
    // Exact arity: a submit with no callback reaches sendKeys with none, as the domain's key-list call did before.
    expect(sendKeys.mock.calls).toEqual([["seat@rig", ["Enter"]], ["seat@rig", ["Enter"], before], ["seat@rig", ["Enter"], before, { blocked: "allow" }]]);
  });

  it("a subclass that overrides sendText or sendKeys is what the domain verbs reach", async () => {
    const seen: string[] = [];
    class Host extends TmuxAdapter {
      override sendText(target: string, text: string): Promise<TmuxResult> { seen.push(`text:${target}:${text}`); return Promise.resolve(OK); }
      override sendKeys(target: string, keys: string[]): Promise<TmuxResult> { seen.push(`keys:${target}:${keys.join("+")}`); return Promise.resolve(OK); }
    }
    const delivery: SeatDelivery = new Host(exec);
    await delivery.sendMessage("a", "b");
    await delivery.submitInput("a");
    expect(seen).toEqual(["text:a:b", "keys:a:Enter"]);
  });
});
