// workspaces-2cmxa: the Code Mode a launch pins. Codex 0.178.0 runs its native code mode (code_mode_host) by default, so a seat that
// opts out must be pinned off explicitly; a launch that runs Code Mode pins it on; anything else pins nothing, exactly as before.
import { describe, expect, it } from "vitest";
import { applyCodeModeToLaunch, renderCodexNativeCodeModeArg, resolveCodeModeLaunchPin } from "../src/domain/provider/ports.js";

// review-284 F1 ruling: for Codex, whose native code mode is on by default, the record must match what runs, so every Codex launch
// that does not run Code Mode is pinned off whatever the seat declares; Claude, Pi and Agy stay byte-identical to base.
describe("resolveCodeModeLaunchPin", () => {
  it.each([
    ["codex", true, true],
    ["codex", false, false],
    ["claude-code", true, true],
    ["claude-code", false, undefined],
    ["pi", true, true],
    ["pi", false, undefined],
    ["agy", true, true],
    ["agy", false, undefined],
    ["terminal", false, undefined],
    [null, false, undefined],
  ] as const)("runtime=%s runs=%s pins %s", (runtime, runs, expected) => {
    expect(resolveCodeModeLaunchPin({ runtime, runs })).toBe(expected);
  });
});

describe("applyCodeModeToLaunch", () => {
  it("keeps an explicit opt-out on the binding, sets an opt-in, and removes codeMode only when nothing is pinned", () => {
    interface Binding { id: string; codeMode?: boolean }
    const bare: Binding = { id: "b" };
    const off: Binding = { id: "b", codeMode: false };
    const on: Binding = { id: "b", codeMode: true };
    expect(applyCodeModeToLaunch(bare, false)).toEqual({ id: "b", codeMode: false });
    expect(applyCodeModeToLaunch(off, true)).toEqual({ id: "b", codeMode: true });
    expect(applyCodeModeToLaunch(on, undefined)).toEqual({ id: "b" });
    expect(applyCodeModeToLaunch(bare, undefined)).toBe(bare);
  });
});

describe("renderCodexNativeCodeModeArg", () => {
  it("renders the pin exactly: on enables, off disables, nothing pinned renders nothing", () => {
    expect(renderCodexNativeCodeModeArg(true)).toBe(" --enable code_mode_host");
    expect(renderCodexNativeCodeModeArg(false)).toBe(" --disable code_mode_host");
    expect(renderCodexNativeCodeModeArg(undefined)).toBe("");
  });
});
