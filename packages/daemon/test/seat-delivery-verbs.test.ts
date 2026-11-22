// workspaces-pocg.2 (2c, verify-sec2's FAIL on group 1): SeatDelivery speaks the domain's verbs, sendMessage and sendKeystrokes (build-arch's
// verdict), not the adapter's sendText and sendKeys; the terminal adapter translates. These rows pin the port's vocabulary, that the domain
// port file names no adapter, and the translation (including that a subclass's override is the one that runs: the hc seat host overrides sendText).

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

  it("its members are sendMessage and sendKeystrokes, and neither adapter verb appears in the port", () => {
    expect(block).toMatch(/\bsendMessage\(/);
    expect(block).toMatch(/\bsendKeystrokes\(/);
    expect(block).not.toMatch(/\bsendText\b/);
    expect(block).not.toMatch(/\bsendKeys\b/);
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

  it("sendKeystrokes is sendKeys with the same arguments and the same result", async () => {
    const adapter = new TmuxAdapter(exec);
    const sendKeys = vi.spyOn(adapter, "sendKeys").mockResolvedValue(OK);
    const before = () => undefined;
    const delivery: SeatDelivery = adapter;
    await expect(delivery.sendKeystrokes("seat@rig", ["Enter"], before)).resolves.toBe(OK);
    expect(sendKeys).toHaveBeenCalledOnce();
    expect(sendKeys).toHaveBeenCalledWith("seat@rig", ["Enter"], before);
  });

  it("a subclass that overrides sendText or sendKeys is what the domain verbs reach", async () => {
    const seen: string[] = [];
    class Host extends TmuxAdapter {
      override sendText(target: string, text: string): Promise<TmuxResult> { seen.push(`text:${target}:${text}`); return Promise.resolve(OK); }
      override sendKeys(target: string, keys: string[]): Promise<TmuxResult> { seen.push(`keys:${target}:${keys.join("+")}`); return Promise.resolve(OK); }
    }
    const delivery: SeatDelivery = new Host(exec);
    await delivery.sendMessage("a", "b");
    await delivery.sendKeystrokes("a", ["C-c", "Enter"]);
    expect(seen).toEqual(["text:a:b", "keys:a:C-c+Enter"]);
  });
});
