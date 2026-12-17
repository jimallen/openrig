// OPR.0.4.6.02 S1 — unit coverage for the SHARED tmux option-defaults applier
// (used by NodeLauncher + SuccessorSessionLauncher) and the pure per-platform
// copy-command table. Scope-discipline teeth (guard b2): mouse/status are
// SESSION-scope (setSessionOption); set-clipboard/copy-command are SERVER-scope
// (setServerOption) — the two are never crossed.
import { describe, it, expect, vi } from "vitest";
import { TmuxAdapter, type TmuxResult } from "../src/adapters/tmux.js";
import {
  TmuxOptionDefaultsApplier,
  resolveCopyCommand,
} from "../src/adapters/tmux-option-defaults.js";
import { HcAdapter } from "../src/adapters/hc-adapter.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { HcClient } from "../src/adapters/hc-client.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { stubOf } from "./helpers/tmux-stub.js";

const OK: TmuxResult = { ok: true };

function mockAdapter(overrides?: {
  setSessionOption?: (s: string, k: string, v: string) => Promise<TmuxResult>;
  setServerOption?: (o: string, v: string) => Promise<TmuxResult>;
}) {
  const setSessionOption = vi.fn(overrides?.setSessionOption ?? (() => Promise.resolve(OK)));
  const setServerOption = vi.fn(overrides?.setServerOption ?? (() => Promise.resolve(OK)));
  const adapter = stubOf<TmuxAdapter>({ setSessionOption, setServerOption });
  return { adapter, setSessionOption, setServerOption };
}

describe("TmuxOptionDefaultsApplier", () => {
  it("does not apply defaults when the host reports that option defaults are unsupported", async () => {
    const { adapter, setSessionOption, setServerOption } = mockAdapter();
    const capability = { terminalOptions: { supported: false } };
    const applier = new TmuxOptionDefaultsApplier({ ...capability, tmuxAdapter: adapter, platform: "darwin", hasCommand: () => true });
    expect(await applier.applyToFreshSession(mintSessionName("fixture@rig"))).toEqual([]);
    expect(setSessionOption).not.toHaveBeenCalled();
    expect(setServerOption).not.toHaveBeenCalled();
  });

  it("sets mouse on + status off (default) on the given session via SESSION scope only", async () => {
    const { adapter, setSessionOption, setServerOption } = mockAdapter();
    const realAdapterWithFakeExec = new TmuxAdapter(() => Promise.reject(new Error("unexpected exec")));
    expect(realAdapterWithFakeExec.terminalOptionDefaultsSupported).toBe(true);
    // default reader (omitted) → statusBar false.
    const warnings = await new TmuxOptionDefaultsApplier({ terminalOptions: { supported: true }, tmuxAdapter: adapter, platform: "darwin", hasCommand: () => true })
      .applyToFreshSession(mintSessionName("r01-dev1@rig"));

    expect(warnings).toEqual([]);
    // mouse + status are SESSION-scope on the exact session name.
    expect(setSessionOption).toHaveBeenCalledWith("r01-dev1@rig", "mouse", "on");
    expect(setSessionOption).toHaveBeenCalledWith("r01-dev1@rig", "status", "off");
    expect(setSessionOption).toHaveBeenCalledWith("r01-dev1@rig", "detach-on-destroy", "on");
    // set-clipboard + copy-command are SERVER-scope — never via setSessionOption.
    const sessionKeys = setSessionOption.mock.calls.map((c) => c[1]);
    expect(sessionKeys).not.toContain("set-clipboard");
    expect(sessionKeys).not.toContain("copy-command");
    expect(setServerOption).toHaveBeenCalledWith("set-clipboard", "on");
  });

  it("sets status on when the config reader returns statusBar=true (future-launches read at apply)", async () => {
    const { adapter, setSessionOption } = mockAdapter();
    const applier = new TmuxOptionDefaultsApplier({ terminalOptions: { supported: true },
      tmuxAdapter: adapter,
      readTmuxOptionDefaults: () => ({ statusBar: true }),
      platform: "linux",
      hasCommand: () => false,
    });
    await applier.applyToFreshSession(mintSessionName("r01-dev1@rig"));
    expect(setSessionOption).toHaveBeenCalledWith("r01-dev1@rig", "status", "on");
  });

  it("falls back to status off when the reader throws", async () => {
    const { adapter, setSessionOption } = mockAdapter();
    const applier = new TmuxOptionDefaultsApplier({ terminalOptions: { supported: true },
      tmuxAdapter: adapter,
      readTmuxOptionDefaults: () => { throw new Error("settings unavailable"); },
      platform: "darwin",
      hasCommand: () => false,
    });
    await applier.applyToFreshSession(mintSessionName("r01-dev1@rig"));
    expect(setSessionOption).toHaveBeenCalledWith("r01-dev1@rig", "status", "off");
  });

  it("asserts server defaults ONCE per applier (memoized) but re-applies session opts every call", async () => {
    const { adapter, setSessionOption, setServerOption } = mockAdapter();
    const applier = new TmuxOptionDefaultsApplier({ terminalOptions: { supported: true }, tmuxAdapter: adapter, platform: "darwin", hasCommand: () => true });

    await applier.applyToFreshSession(mintSessionName("sess-a"));
    await applier.applyToFreshSession(mintSessionName("sess-b"));

    // set-clipboard asserted exactly once across both launches (shared memo).
    const clipCalls = setServerOption.mock.calls.filter((c) => c[0] === "set-clipboard");
    expect(clipCalls).toHaveLength(1);
    // but each fresh session still gets its own mouse+status.
    expect(setSessionOption).toHaveBeenCalledWith("sess-a", "mouse", "on");
    expect(setSessionOption).toHaveBeenCalledWith("sess-b", "mouse", "on");
  });

  it("darwin sets copy-command=pbcopy via SERVER scope", async () => {
    const { adapter, setServerOption } = mockAdapter();
    await new TmuxOptionDefaultsApplier({ hasCommand: () => false, terminalOptions: { supported: true }, tmuxAdapter: adapter, platform: "darwin" }).applyToFreshSession(mintSessionName("s"));
    expect(setServerOption).toHaveBeenCalledWith("copy-command", "pbcopy");
  });

  it("linux without wl-copy/xclip skips copy-command (falls back to set-clipboard OSC 52)", async () => {
    const { adapter, setServerOption } = mockAdapter();
    await new TmuxOptionDefaultsApplier({ terminalOptions: { supported: true }, tmuxAdapter: adapter, platform: "linux", hasCommand: () => false }).applyToFreshSession(mintSessionName("s"));
    const copyCalls = setServerOption.mock.calls.filter((c) => c[0] === "copy-command");
    expect(copyCalls).toHaveLength(0);
    // set-clipboard is still asserted.
    expect(setServerOption).toHaveBeenCalledWith("set-clipboard", "on");
  });

  it("collects non-fatal warnings when an option-set fails and never throws", async () => {
    const { adapter } = mockAdapter({
      setSessionOption: (_s, k) =>
        Promise.resolve(k === "mouse" ? { ok: false, code: "unknown", message: "boom" } : OK),
      setServerOption: (o) =>
        Promise.resolve(o === "set-clipboard" ? { ok: false, code: "unknown", message: "no server" } : OK),
    });
    const applier = new TmuxOptionDefaultsApplier({ terminalOptions: { supported: true }, tmuxAdapter: adapter, platform: "linux", hasCommand: () => false });
    const warnings = await applier.applyToFreshSession(mintSessionName("sess-x"));
    expect(warnings.some((w) => w.includes("mouse") && w.includes("boom"))).toBe(true);
    expect(warnings.some((w) => w.includes("set-clipboard") && w.includes("no server"))).toBe(true);
  });
});

describe("TmuxOptionDefaultsApplier on an hc seat host", () => {
  it("reports no warnings: tmux built-in options have no hc counterpart, so none are applied", async () => {
    // The real hc adapter, pointed at a socket nothing listens on: `mouse`, `status` and `detach-on-destroy` are refused by
    // the adapter before any call to the core (a launch reported three "option not set" warnings for every hc seat).
    const adapter = new HcAdapter(new HcClient("/nonexistent/w17-option-defaults.sock"), { clock: systemClock, monotonicClock: nodeMonotonicClock });
    expect(adapter.terminalOptionDefaultsSupported).toBe(false);
    const warnings = await new TmuxOptionDefaultsApplier({ tmuxAdapter: adapter, terminalOptions: { supported: adapter.terminalOptionDefaultsSupported }, platform: "linux", hasCommand: () => false })
      .applyToFreshSession(mintSessionName("dev-a@rig"));
    expect(warnings).toEqual([]);
  });
});

describe("resolveCopyCommand (pure per-platform table)", () => {
  it("darwin → pbcopy", () => {
    expect(resolveCopyCommand("darwin", () => false)).toBe("pbcopy");
  });
  it("linux → wl-copy when present", () => {
    expect(resolveCopyCommand("linux", (b) => b === "wl-copy")).toBe("wl-copy");
  });
  it("linux → xclip when wl-copy absent but xclip present", () => {
    expect(resolveCopyCommand("linux", (b) => b === "xclip")).toBe("xclip -selection clipboard -i");
  });
  it("linux → null when neither present (OSC 52 fallback)", () => {
    expect(resolveCopyCommand("linux", () => false)).toBeNull();
  });
  it("other platforms → null", () => {
    expect(resolveCopyCommand("win32", () => true)).toBeNull();
  });
});

describe("TmuxAdapter guardedInput error message coercion parity (R49)", () => {
  it("preserves String(error.message) for non-Error thrown objects carrying message", async () => {
    const adapter = new TmuxAdapter(() => Promise.reject(new Error("unexpected exec")));
    const rejectRaw = (raw: unknown): Promise<never> => new Promise((_res, rej) => {
      const rejectFn: (reason: unknown) => void = rej;
      rejectFn(raw);
    });
    const fakeGuard = stubOf<NonNullable<TmuxAdapter["deliveryGuard"]>>({
      maybeTarget: () => null,
      input: () => rejectRaw({ code: "guard_denied", message: "bad pane" }),
    });
    adapter.deliveryGuard = fakeGuard;
    const strRes = await adapter.sendKeys("dev@rig", ["Enter"]);
    expect(strRes).toEqual({ ok: false, code: "guard_denied", message: "bad pane" });

    adapter.deliveryGuard = stubOf<NonNullable<TmuxAdapter["deliveryGuard"]>>({
      maybeTarget: () => null,
      input: () => rejectRaw({ code: "guard_numeric", message: 404 }),
    });
    const numRes = await adapter.sendKeys("dev@rig", ["Enter"]);
    expect(numRes).toEqual({ ok: false, code: "guard_numeric", message: "404" });
  });
});
