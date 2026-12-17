// 39r49 L369 — the resume probe for a session with no cwd of its own runs in the INJECTED working directory
// (ResumeMetadataRefresherDeps.workingDirectory), never in the daemon process's own working directory
// (workspaces-pocg.32.8: the domain does not read process.cwd()).
//
// Every other suite injects `() => process.cwd()`, which is indistinguishable from a process-cwd read. Here the
// injected directory differs from process.cwd(), so a probe started in the wrong directory shows.

import { describe, expect, it, vi } from "vitest";
import { nodeResumeMetadataFiles } from "../src/adapters/node-resume-metadata-files.js";
import { sqliteCodexThreadLogStore } from "../src/adapters/sqlite-codex-thread-log-store.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { ResumeMetadataRefresher } from "../src/domain/resume-metadata-refresher.js";
import type { SessionRecords } from "../src/domain/session-records.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { stubOf } from "./helpers/tmux-stub.js";

const INJECTED_DIR = "/injected-working-dir-39r49";

type SeatDeliveryGuard = NonNullable<TmuxAdapter["deliveryGuard"]>;
type ResumeMetadataRefresherDeps = ConstructorParameters<typeof ResumeMetadataRefresher>[0];

function records(): SessionRecords {
  return stubOf<SessionRecords>({
    isForkClaimingHeldToken: vi.fn(() => false),
    writeResumeToken: vi.fn(() => ({ written: true as const })),
    clearResumeToken: vi.fn(),
    markResumeProbeResult: vi.fn(),
    restampResumeFreshness: vi.fn(() => true),
  });
}

/** A tmux whose probe pane never starts (ok: false), recording the directory each creation path was asked to use. */
function recordingTmux(guarded: boolean) {
  const refused = { ok: false as const, code: "unavailable", message: "no pane in this test" };
  const createProbeSession = vi.fn<(...args: [name: string, cwd?: string]) => Promise<typeof refused>>(() => Promise.resolve(refused));
  const createSession = vi.fn<(...args: [name: string, cwd?: string]) => Promise<typeof refused>>(() => Promise.resolve(refused));
  const tmux = stubOf<TmuxAdapter>({
    createProbeSession,
    createSession,
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    sessionNameFrom: (label: string) => TmuxAdapter.prototype.sessionNameFrom(label),
    ...(guarded ? { deliveryGuard: stubOf<SeatDeliveryGuard>({}) } : {}),
  });
  return { tmux, createProbeSession, createSession };
}

function deps(tmux: TmuxAdapter, workingDirectory: (() => string) | null): ResumeMetadataRefresherDeps {
  const base: ResumeMetadataRefresherDeps = {
    workingDirectory: () => INJECTED_DIR,
    files: nodeResumeMetadataFiles,
    codexThreadLogStore: sqliteCodexThreadLogStore,
    claudeConfigDir: undefined,
    host: fixedHostEnvironment(),
    sessionRecords: records(),
    tmuxAdapter: tmux,
    sleep: () => Promise.resolve(),
  };
  if (workingDirectory === null) Reflect.deleteProperty(base, "workingDirectory");
  else base.workingDirectory = workingDirectory;
  return base;
}

const session = (cwd: string | null) => ({
  sessionId: "sess-39r49",
  sessionName: mintSessionName("dev-design@demo-rig"),
  runtime: "claude-code" as const,
  resumeType: "claude_id" as const,
  resumeToken: "abc-123",
  cwd,
});

describe("39r49 L369 resume probe working directory comes from the injected dependency", () => {
  it("a guarded terminal's probe pane for a session with no cwd starts in the injected directory, not process.cwd()", async () => {
    expect(INJECTED_DIR).not.toBe(process.cwd());
    const { tmux, createProbeSession, createSession } = recordingTmux(true);
    await new ResumeMetadataRefresher(deps(tmux, () => INJECTED_DIR)).refresh([session(null)]);
    expect(createProbeSession).toHaveBeenCalledTimes(1);
    expect(createProbeSession.mock.calls[0]?.[1]).toBe(INJECTED_DIR);
    expect(createSession).not.toHaveBeenCalled();
  });

  it("an unguarded terminal's probe pane for a session with no cwd starts in the injected directory", async () => {
    const { tmux, createProbeSession, createSession } = recordingTmux(false);
    await new ResumeMetadataRefresher(deps(tmux, () => INJECTED_DIR)).refresh([session(null)]);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession.mock.calls[0]?.[1]).toBe(INJECTED_DIR);
    expect(createProbeSession).not.toHaveBeenCalled();
  });

  it("a session's own cwd wins over the injected directory", async () => {
    const { tmux, createProbeSession } = recordingTmux(true);
    await new ResumeMetadataRefresher(deps(tmux, () => INJECTED_DIR)).refresh([session("/the/seat/own/cwd")]);
    expect(createProbeSession.mock.calls[0]?.[1]).toBe("/the/seat/own/cwd");
  });

  it("with no working directory injected the probe is never started in the process's own directory (no silent fallback)", async () => {
    const guarded = recordingTmux(true);
    const unguarded = recordingTmux(false);
    await new ResumeMetadataRefresher(deps(guarded.tmux, null)).refresh([session(null)]).catch(() => undefined);
    await new ResumeMetadataRefresher(deps(unguarded.tmux, null)).refresh([session(null)]).catch(() => undefined);
    const startedIn = [...guarded.createProbeSession.mock.calls, ...unguarded.createSession.mock.calls].map((call) => call[1]);
    expect(startedIn).not.toContain(process.cwd());
    expect(startedIn).toEqual([]);
  });
});
