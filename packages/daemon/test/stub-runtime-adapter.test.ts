import { createHash } from "node:crypto";
// Slice 51-01 stub-runtime — TEST-ONLY RED for the undisputed mechanical FACT 5 (readiness honesty).
//
// Production is HELD (pre-edit gate). The stub adapter class does not exist yet, so each test
// dynamic-imports `../src/adapters/stub-runtime-adapter.js` INSIDE the test — the file still collects
// (its other siblings, if any, stay green) and each fact reds INDEPENDENTLY at the import. But per Guard
// REV1, the bodies are FULLY EXECUTABLE after the import: a bare `StubRuntimeAdapter` export still fails
// these readiness assertions (it must return ready only for live evidence and not-ready for
// absent/exited/stale evidence). FACT3 (ordered dual-delivery) and FACT4 (pod-aware resumed dispatch)
// live at production altitude in startup-orchestrator.test.ts / restore-orchestrator.test.ts respectively.
//
// The EXACT readiness mechanism (sidecar file vs pane marker vs …) is a revised-packet / first-production
// -RED design point (Guard). These pin only the INTERFACE-LEVEL contract via concrete injected fs/tmux
// evidence: ReadinessResult.ready is true for a live/ready seat and false for absent/exited/stale. The
// injected evidence shape below is provisional-to-design and is finalized when the adapter ships.
//
// FROZEN: encodes NONE of the disputed surface (hook channel / structured usage_limit / compaction /
// script packaging). Readiness only.
import { describe, it, expect, vi } from "vitest";
import { must } from "./helpers/must.js";

const STUB_ADAPTER_MODULE = "../src/adapters/stub-runtime-adapter.js";

// Provisional injected-dependency shapes (finalized against the shipped constructor). A live seat: the
// tmux session exists AND a ready marker/state is present. Dead: session gone / exited / stale.
function memFs(files: Record<string, string> = {}) {
  return {
    readFile: (p: string) => { if (p in files) return must(files[p]); throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" }); },
    exists: (p: string) => p in files,
    writeFile: vi.fn(),
  };
}
function tmuxWith(opts: { hasSession?: boolean; pane?: string }) {
  return {
    hasSession: vi.fn(() => Promise.resolve(opts.hasSession ?? false)),
    capturePaneContent: vi.fn(() => Promise.resolve(opts.pane ?? "")),
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    listSessions: vi.fn(() => Promise.resolve([])),
    listWindows: vi.fn(() => Promise.resolve([])),
    listPanes: vi.fn(() => Promise.resolve([])),
  };
}
const binding = { tmuxSession: "dev-impl@test-rig", cwd: "/work" };

describe("StubRuntimeAdapter.checkReady — readiness honesty (RED: adapter absent until production CLEAR)", () => {
  // FACT5a — READY-POSITIVE control: a live seat (session present + ready evidence) reports ready.
  // Without this positive control a permanently-not-ready implementation would pass every negative.
  it("FACT5a: reports READY for a live seat with ready evidence", async () => {
    const mod = await import(STUB_ADAPTER_MODULE) as { StubRuntimeAdapter: new (deps: unknown) => { checkReady(b: unknown): Promise<{ ready: boolean; code?: string }> } }; // RED now: module absent
    const adapter = new mod.StubRuntimeAdapter({ tmux: tmuxWith({ hasSession: true, pane: "STUB_READY\n" }), fsOps: memFs({ "/work/.openrig/stub/state.json": JSON.stringify({ ready: true }) }) });
    const result = await adapter.checkReady(binding);
    expect(result.ready, "a live/ready stub seat must report ready").toBe(true);
  });

  // FACT5b — ABSENT negative: no session, no state → not ready.
  it("FACT5b: reports NOT ready when the stub seat is absent (no session/state)", async () => {
    const mod = await import(STUB_ADAPTER_MODULE) as { StubRuntimeAdapter: new (deps: unknown) => { checkReady(b: unknown): Promise<{ ready: boolean }> } }; // RED now
    const adapter = new mod.StubRuntimeAdapter({ tmux: tmuxWith({ hasSession: false }), fsOps: memFs() });
    const result = await adapter.checkReady(binding);
    expect(result.ready, "an absent stub seat must not report ready").toBe(false);
  });

  // FACT5c — EXITED negative: a recorded exit → not ready.
  it.each<{ code: unknown; rendered: string }>([{ code: 1, rendered: "1" }, { code: null, rendered: "unknown" }, { code: undefined, rendered: "unknown" }, { code: "1", rendered: "unknown" }, { code: false, rendered: "unknown" }, { code: [1], rendered: "unknown" }, { code: { invalid: true }, rendered: "unknown" }])("FACT5c: reports NOT ready when the stub process has exited", async ({ code, rendered }) => {
    const mod = await import(STUB_ADAPTER_MODULE) as { StubRuntimeAdapter: new (deps: unknown) => { checkReady(b: unknown): Promise<{ ready: boolean }> } }; // RED now
    const adapter = new mod.StubRuntimeAdapter({ tmux: tmuxWith({ hasSession: true }), fsOps: memFs({ "/work/.openrig/stub/state.json": JSON.stringify({ ready: false, exited: { code } }) }) });
    const result = await adapter.checkReady(binding);
    expect(result.ready, "an exited stub process must not report ready").toBe(false);
    expect(result).toMatchObject({ code: "runner_exited", reason: `stub-runner exited (code ${rendered})` });
  });

  // FACT5d — STALE negative: stale pane bytes with no live evidence must NOT prove current liveness.
  it("FACT5d: reports NOT ready on stale pane bytes without live evidence", async () => {
    const mod = await import(STUB_ADAPTER_MODULE) as { StubRuntimeAdapter: new (deps: unknown) => { checkReady(b: unknown): Promise<{ ready: boolean }> } }; // RED now
    const adapter = new mod.StubRuntimeAdapter({ tmux: tmuxWith({ hasSession: false, pane: "STUB_READY (stale)\n" }), fsOps: memFs() });
    const result = await adapter.checkReady(binding);
    expect(result.ready, "stale pane bytes must not prove current liveness").toBe(false);
  });
});

// S4g: the stub adapter's send_text leg goes by the one send, the orchestrator's, which strips it (OF-160, OF-169: startup-pump.test.ts).
describe("S4g: StubRuntimeAdapter send_text startup files go by the one send", () => {
  const file = {
    path: "startup/pack.md", absolutePath: "/work/startup/pack.md", ownerRoot: "/work",
    deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"],
  };
  async function stub(tmux: ReturnType<typeof tmuxWith>) {
    const mod = await import(STUB_ADAPTER_MODULE) as { StubRuntimeAdapter: new (deps: unknown) => {
      deliverStartup(files: unknown[], b: unknown, send?: (text: string) => Promise<void>): Promise<{ delivered: number; failed: { path: string; error: string }[] }> } };
    return new mod.StubRuntimeAdapter({ tmux, fsOps: memFs({ "/work/startup/pack.md": "text" }), sleep: async () => { await Promise.resolve(); } });
  }

  it("hands the text to it and types nothing itself", async () => {
    const tmux = tmuxWith({ hasSession: true });
    const sent: string[] = [];
    const result = await (await stub(tmux)).deliverStartup([file], { tmuxSession: "dev-impl@test-rig", cwd: "/work" }, (text) => { sent.push(text); return Promise.resolve(); });
    expect(result).toMatchObject({ delivered: 1, failed: [] });
    expect(sent).toEqual(["text"]);
    expect(tmux.sendText).not.toHaveBeenCalled();
    expect(tmux.sendKeys).not.toHaveBeenCalled();
  });

  it("reports the real guarded role bytes and path after delivery", async () => {
    const mod = await import(STUB_ADAPTER_MODULE) as { StubRuntimeAdapter: new (deps: unknown) => {
      deliverStartup(files: unknown[], b: unknown, send?: (text: string, startupFile: { path: string }) => Promise<void>): Promise<{ deliveredFiles?: { absolutePath: string; realPath: string; digest: string }[]; deliveredRoleFiles?: string[] }> } };
    const raw = Buffer.from([0x61, 0xff, 0x62]);
    const fs = { ...memFs({ "/work/startup/pack.md": raw.toString("utf8") }), readPersonaRole: () => ({ content: raw.toString("utf8"), raw, realPath: "/release/a/role.md" }) };
    const adapter = new mod.StubRuntimeAdapter({ tmux: tmuxWith({ hasSession: true }), fsOps: fs, sleep: async () => { await Promise.resolve(); } });
    const sent: string[] = [];
    const paths: string[] = [];
    const result = await adapter.deliverStartup([{ ...file, orientation: "role" }], { tmuxSession: "dev-impl@test-rig", cwd: "/work" }, (text, startupFile) => { sent.push(text); paths.push(startupFile.path); return Promise.resolve(); });
    expect(sent).toEqual([raw.toString("utf8")]);
    expect(paths).toEqual([file.path]);
    expect(result.deliveredRoleFiles).toEqual([file.absolutePath]);
    expect(result.deliveredFiles).toEqual([{ absolutePath: file.absolutePath, realPath: "/release/a/role.md", digest: createHash("sha256").update(raw).digest("hex") }]);
  });

  it("with no send, a required file fails and nothing is typed", async () => {
    const tmux = tmuxWith({ hasSession: true });
    const result = await (await stub(tmux)).deliverStartup([file], { tmuxSession: "dev-impl@test-rig", cwd: "/work" });
    expect(typeof result.failed[0]?.error).toBe("string");
    expect(result.failed[0]?.error).toContain("has no send");
    expect(result.failed).toEqual([{ path: "startup/pack.md", error: result.failed[0]?.error }]);
    expect(tmux.sendText).not.toHaveBeenCalled();
  });
});
