// 39r49 L369 (updated for workspaces-nh8w Option B) — the read-only Claude resume file check for a
// session with no cwd of its own derives its project slug from the INJECTED working directory
// (ResumeMetadataRefresherDeps.workingDirectory), never from process.cwd() (workspaces-pocg.32.8),
// and never spawns a tmux probe session.
import { describe, expect, it, vi } from "vitest";
import { sqliteCodexThreadLogStore } from "../src/adapters/sqlite-codex-thread-log-store.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import {
  ResumeMetadataRefresher,
  type ClaudeConversationProbeTarget,
  type ResumeMetadataFiles,
} from "../src/domain/resume-metadata-refresher.js";
import type { SessionRecords } from "../src/domain/session-records.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { stubOf } from "./helpers/tmux-stub.js";

const INJECTED_DIR = "/injected-working-dir-39r49";

type SeatDeliveryGuard = NonNullable<TmuxAdapter["deliveryGuard"]>;
type ResumeMetadataRefresherDeps = ConstructorParameters<typeof ResumeMetadataRefresher>[0];

function records(): SessionRecords {
  return stubOf<SessionRecords>({
    continuityOutcomeOfSession: vi.fn(() => null),
    sessionRowsHoldingResumeToken: vi.fn(() => []),
    writeResumeToken: vi.fn(() => ({ written: true as const })),
    clearResumeToken: vi.fn(),
    markResumeProbeResult: vi.fn(),
    restampResumeFreshness: vi.fn(() => true),
  });
}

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

function recordingFiles() {
  const inspected: ClaudeConversationProbeTarget[] = [];
  const files: ResumeMetadataFiles = {
    readBoundedSessionFile: () => undefined,
    inspectClaudeConversation: vi.fn((target: ClaudeConversationProbeTarget) => {
      inspected.push(target);
      return { kind: "absent" as const };
    }),
  };
  return { files, inspected };
}

function deps(
  tmux: TmuxAdapter,
  files: ResumeMetadataFiles,
  workingDirectory: (() => string) | null,
): ResumeMetadataRefresherDeps {
  const base: ResumeMetadataRefresherDeps = {
    workingDirectory: () => INJECTED_DIR,
    files,
    codexThreadLogStore: sqliteCodexThreadLogStore,
    claudeConfigDir: "/daemon-claude",
    host: fixedHostEnvironment(),
    sessionRecords: records(),
    tmuxAdapter: tmux,
    sleep: () => Promise.resolve(),
    clock: systemClock, monotonicClock: nodeMonotonicClock,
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
  it("a guarded terminal's resume check for a session with no cwd inspects the injected directory's project slug, never process.cwd(), and spawns no tmux", async () => {
    expect(INJECTED_DIR).not.toBe(process.cwd());
    const { tmux, createProbeSession, createSession } = recordingTmux(true);
    const { files, inspected } = recordingFiles();
    await new ResumeMetadataRefresher(deps(tmux, files, () => INJECTED_DIR)).refresh([session(null)]);
    expect(inspected).toEqual([{ configDir: "/daemon-claude", cwd: INJECTED_DIR, resumeToken: "abc-123" }]);
    expect(createProbeSession).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
  });

  it("an unguarded terminal's resume check for a session with no cwd inspects the injected directory's project slug and spawns no tmux", async () => {
    const { tmux, createProbeSession, createSession } = recordingTmux(false);
    const { files, inspected } = recordingFiles();
    await new ResumeMetadataRefresher(deps(tmux, files, () => INJECTED_DIR)).refresh([session(null)]);
    expect(inspected).toEqual([{ configDir: "/daemon-claude", cwd: INJECTED_DIR, resumeToken: "abc-123" }]);
    expect(createSession).not.toHaveBeenCalled();
    expect(createProbeSession).not.toHaveBeenCalled();
  });

  it("a session's own cwd wins over the injected directory", async () => {
    const { tmux } = recordingTmux(true);
    const { files, inspected } = recordingFiles();
    await new ResumeMetadataRefresher(deps(tmux, files, () => INJECTED_DIR)).refresh([session("/the/seat/own/cwd")]);
    expect(inspected).toEqual([{ configDir: "/daemon-claude", cwd: "/the/seat/own/cwd", resumeToken: "abc-123" }]);
  });

  it("with no working directory injected the check never falls back to process.cwd()", async () => {
    const guarded = recordingTmux(true);
    const unguarded = recordingTmux(false);
    const f1 = recordingFiles();
    const f2 = recordingFiles();
    await new ResumeMetadataRefresher(deps(guarded.tmux, f1.files, null)).refresh([session(null)]).catch(() => undefined);
    await new ResumeMetadataRefresher(deps(unguarded.tmux, f2.files, null)).refresh([session(null)]).catch(() => undefined);
    const checked = [...f1.inspected, ...f2.inspected];
    expect(checked).toEqual([]);
    expect(guarded.createProbeSession).not.toHaveBeenCalled();
    expect(unguarded.createSession).not.toHaveBeenCalled();
  });
});
