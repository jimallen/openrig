import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { submitThrough } from "./helpers/sender-alias.js";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import type { ResumeTokenWrite } from "../src/domain/resume-token-policy.js";
import type { SessionRecords } from "../src/domain/session-records.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { ResumeMetadataRefresher } from "../src/domain/resume-metadata-refresher.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { shellWord } from "../src/adapters/tmux-server.js";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

// OF-75. The daemon types lines into panes and terminals, and records the resume tokens and session
// names those lines are built from. Production consequences pinned here:
//   - a session name or resume token outside [A-Za-z0-9._@-] never reaches a pane through the resume probe;
//   - a token an adapter reported, the sidecar held, or a restore resumed is not stored unless well-formed, because
//     the next restore and the next probe type it back into a pane;
//   - a claimed session cannot carry a name that is more than one shell word;
// The recipes are restated here (not imported): the typed-word set, the shell quoting.

const HOSTILE = [
  ["a shell separator", "tok;touch-x"],
  ["a space", "tok en"],
  ["a single quote", "tok'x"],
  ["a double quote", 'tok"x'],
  ["a command substitution", "$(touch-x)"],
  ["a backtick", "`touch-x`"],
  ["a newline", "tok\nx"],
  ["a pipe", "tok|x"],
  ["a glob", "tok*"],
  ["a slash", "tok/x"],
] as const;

describe("resume probe accepts only shell-inert words and reads files without touching tmux (OF-75 / nh8w)", () => {
  function probeWith(sessionName: string, token: string) {
    const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = {
      createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
      sendText, sendMessage: sendText,
      sendKeys, submitInput: submitThrough(sendKeys),
      getPaneCommand: vi.fn(() => Promise.resolve("zsh")),
      capturePaneContent: vi.fn(() => Promise.resolve("")),
      killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
      hasSession: vi.fn(() => Promise.resolve(true)),
      sessionNameFrom: (label: string) => TmuxAdapter.prototype.sessionNameFrom(label),
    };
    const inspectClaudeConversation = vi.fn(() => ({ kind: "present" as const, sizeBytes: 18, head: '{"type":"user"}\n' }));
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), claudeConfigDir: "/claude", host: fixedHostEnvironment(),
      sessionRecords: stubOf<SessionRecords>({}), tmuxAdapter: stubOf<TmuxAdapter>(tmux),
      files: { readBoundedSessionFile: () => undefined, inspectClaudeConversation },
      sleep: async () => { await Promise.resolve(); }, homeDir: "/tmp", clock: systemClock, monotonicClock: nodeMonotonicClock,
    });
    const probeClaude = Reflect.get(refresher, "defaultProbeClaudeResume") as (s: string, t: string, c: string) => string;
    return { tmux, inspectClaudeConversation, result: Promise.resolve(probeClaude.call(refresher, sessionName, token, "/tmp")) };
  }

  it.each([
    ["a token of 201 characters", "seat@rig", "t".repeat(201)],
    ["a seat name of 201 characters", `${"s".repeat(199)}@r`, "tok-1"],
  ])("%s is inconclusive and nothing is inspected or typed (OF-108)", async (_label, name, token) => {
    const { tmux, inspectClaudeConversation, result } = probeWith(name, token);
    expect(await result).toBe("inconclusive");
    expect(inspectClaudeConversation).not.toHaveBeenCalled();
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(tmux.sendText).not.toHaveBeenCalled();
  });

  it("control: a token and a seat name of exactly 200 characters are inspected read-only without touching tmux (OF-108)", async () => {
    const { tmux, inspectClaudeConversation, result } = probeWith(`${"s".repeat(198)}@r`, "t".repeat(200));
    expect(await result).toBe("resumable");
    expect(inspectClaudeConversation).toHaveBeenCalledTimes(1);
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(tmux.sendText).not.toHaveBeenCalled();
  });

  it.each(HOSTILE)("a token holding %s is inconclusive and nothing is inspected or typed", async (_label, token) => {
    const { tmux, inspectClaudeConversation, result } = probeWith("seat@rig", token);
    expect(await result).toBe("inconclusive");
    expect(inspectClaudeConversation).not.toHaveBeenCalled();
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(tmux.sendText).not.toHaveBeenCalled();
    expect(tmux.sendKeys).not.toHaveBeenCalled();
  });

  it.each(HOSTILE)("a seat name holding %s is inconclusive and nothing is inspected or typed", async (_label, name) => {
    const { tmux, inspectClaudeConversation, result } = probeWith(name, "tok-1");
    expect(await result).toBe("inconclusive");
    expect(inspectClaudeConversation).not.toHaveBeenCalled();
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(tmux.sendText).not.toHaveBeenCalled();
  });

  it.each(["dev-impl@my-rig", "r01-dev1.impl_2", "0f8fad5b-d9cb-469f-a165-70867728950e"])(
    "control: the typed-word set admits %s (reaches read-only file check, never tmux)", async (word) => {
      const { tmux, inspectClaudeConversation, result } = probeWith(word.includes("@") || word.startsWith("r01") ? word : "seat@rig", word.includes("@") || word.startsWith("r01") ? "tok-1" : word);
      expect(await result).toBe("resumable");
      expect(inspectClaudeConversation).toHaveBeenCalledTimes(1);
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(tmux.sendText).not.toHaveBeenCalled();
    });
});

describe("sidecar token fill stores only a well-formed token (OF-75)", () => {
  function fill(sessionId: string | undefined) {
    const writeResumeToken = vi.fn((): ResumeTokenWrite => ({ written: true }));
    const sessionRecords = stubOf<SessionRecords>({ continuityOutcomeOfSession: vi.fn(() => null), sessionRowsHoldingResumeToken: vi.fn(() => []), writeResumeToken, clearResumeToken: vi.fn() });
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), claudeConfigDir: undefined, host: fixedHostEnvironment(),
      sessionRecords,
      tmuxAdapter: stubOf<TmuxAdapter>({ getPaneCommand: vi.fn(() => Promise.resolve("claude")) }),
      contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: sessionId } }) },
      clock: systemClock, monotonicClock: nodeMonotonicClock,
    });
    return { writeResumeToken, run: () => refresher.refresh([
      { sessionId: "sess-c", sessionName: mintSessionName("seat@rig"), runtime: "claude-code", resumeType: null, resumeToken: null },
    ]) };
  }

  it.each(HOSTILE)("a sidecar session id holding %s is not written", async (_label, token) => {
    const { writeResumeToken, run } = fill(token);
    await run();
    expect(writeResumeToken).not.toHaveBeenCalled();
  });

  it("control: a well-formed sidecar session id is written trimmed, as scrape", async () => {
    const { writeResumeToken, run } = fill("  abc-123_x.y  ");
    await run();
    expect(writeResumeToken).toHaveBeenCalledWith("sess-c", "claude_id", "abc-123_x.y", "scrape");
  });
});

describe("the codex thread id read from a live process is stored only when well-formed (OF-108)", () => {
  // The id comes from Codex's own logs database, and the next restore types it back into a pane
  // (`codex resume '<id>'`), so the census write is held to the same format as every other observed token.
  function census(threadId: string) {
    const writeResumeToken = vi.fn((): ResumeTokenWrite => ({ written: true }));
    const sessionRecords = stubOf<SessionRecords>({ continuityOutcomeOfSession: vi.fn(() => null), sessionRowsHoldingResumeToken: vi.fn(() => []), writeResumeToken, markResumeProbeResult: vi.fn() });
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), claudeConfigDir: undefined, host: fixedHostEnvironment(),
      sessionRecords,
      tmuxAdapter: stubOf<TmuxAdapter>({ getPanePid: vi.fn(() => Promise.resolve(100)) }),
      listProcesses: () => Promise.resolve([{ pid: 100, ppid: 1, command: "-zsh" }, { pid: 200, ppid: 100, command: "codex --no-alt-screen" }]),
      readCodexThreadIdByPid: () => Promise.resolve(threadId),
      sleep: async () => { await Promise.resolve(); },
      clock: systemClock, monotonicClock: nodeMonotonicClock,
    });
    return { writeResumeToken, run: () => refresher.refresh([
      { sessionId: "sess-x", sessionName: mintSessionName("seat@rig"), runtime: "codex", resumeType: null, resumeToken: null },
    ]) };
  }

  it.each(HOSTILE)("a thread id holding %s is not written", async (_label, id) => {
    const { writeResumeToken, run } = census(id);
    await run();
    expect(writeResumeToken).not.toHaveBeenCalled();
  });

  it("a thread id past 200 characters is not written", async () => {
    const { writeResumeToken, run } = census("a".repeat(201));
    await run();
    expect(writeResumeToken).not.toHaveBeenCalled();
  });

  it("control: a well-formed thread id is written trimmed, as scrape", async () => {
    const { writeResumeToken, run } = census("  019a-bc12_x.y  ");
    await run();
    expect(writeResumeToken).toHaveBeenCalledWith("sess-x", "codex_id", "019a-bc12_x.y", "scrape");
  });
});

describe("a claimed session name is one shell word (OF-75)", () => {
  let db: Database.Database;
  let registry: SessionRegistry;
  let nodeId: string;
  beforeEach(() => {
    db = createFullTestDb();
    registry = new SessionRegistry(new SqliteSessionRecords(db));
    const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
    nodeId = repo.addNode(repo.createRig("rig").id, mintLogicalId("impl"), { runtime: "claude-code" }).id;
  });
  afterEach(() => { db.close(); });
  const rows = () => (db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n;

  it.each([
    ["a space", "my session"],
    ["a shell separator", "seat;touch-x@rig"],
    ["a quote", "seat'x@rig"],
    ["a command substitution", "$(touch-x)@rig"],
    ["a newline", "seat\nx@rig"],
    ["a colon", "bad:seat@rig"],
    ["nothing", ""],
  ])("refuses a name holding %s and records no session", (_label, name) => {
    expect(() => registry.registerClaimedSession(mintNodeId(nodeId), name)).toThrow(/Invalid claimed session name/);
    expect(rows()).toBe(0);
  });

  it.each(["dev-impl@my-rig", "adopted-session", "r01-dev1-impl", "a.b_c-d@e"])("control: admits %s", (name) => {
    expect(registry.registerClaimedSession(mintNodeId(nodeId), name).sessionName).toBe(name);
    expect(rows()).toBe(1);
  });

  // OF-108: the cap is restated here (200), not imported.
  it("admits a name of exactly 200 characters", () => {
    const name = `${"a".repeat(198)}@r`;
    expect(name).toHaveLength(200);
    expect(registry.registerClaimedSession(mintNodeId(nodeId), name).sessionName).toBe(name);
  });

  it("refuses a name of 201 characters, records no session, and does not echo the whole name", () => {
    const name = `${"a".repeat(199)}@r`;
    expect(name).toHaveLength(201);
    let message = "";
    try { registry.registerClaimedSession(mintNodeId(nodeId), name); } catch (err) { message = (err as Error).message; }
    expect(message).toMatch(/Invalid claimed session name/);
    expect(message.length).toBeLessThan(200);
    expect(rows()).toBe(0);
  });

  it("truncates the echo of a long hostile name too", () => {
    const name = "a;".repeat(400);
    let message = "";
    try { registry.registerClaimedSession(mintNodeId(nodeId), name); } catch (err) { message = (err as Error).message; }
    expect(message).toMatch(/Invalid claimed session name/);
    expect(message.length).toBeLessThan(200);
  });
});

describe("the claude launch line quotes the seat name (OF-108)", () => {
  // A claude seat's launch line is parsed by the pane shell. The name is a session name (validated where a seat is
  // launched), but the adapter is the last place before the shell, so it quotes whatever it is given.
  const SEAT = "exec-cos@eztrack";
  async function sentOf(name: string, extra: { resumeToken?: string; forkSource?: { kind: "native_id"; value: string } } = {}): Promise<string> {
    const sendText = vi.fn<(target: string, text: string) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const }));
    const tmux = mockShellCommand(stubOf<TmuxAdapter>({
      sendText, hasSession: vi.fn(() => Promise.resolve(true)), getPaneCommand: vi.fn(() => Promise.resolve("claude")), capturePaneContent: vi.fn(() => Promise.resolve("")),
      createSession: vi.fn(() => Promise.resolve({ ok: true as const })), killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
      listSessions: vi.fn(() => Promise.resolve([])), listWindows: vi.fn(() => Promise.resolve([])), listPanes: vi.fn(() => Promise.resolve([])),
      getPanePid: vi.fn(() => Promise.resolve(null)), sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    }));
    const fsOps = stubOf<ClaudeAdapterFsOps>({ readFile: () => { throw new Error("not found"); }, writeFile: () => { return; }, exists: () => false, mkdirp: () => { return; }, copyFile: () => { return; }, listFiles: () => [] });
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps, sleep: async () => { await Promise.resolve(); }, sessionIdFactory: () => "sess-1" });
    const binding: NodeBinding = { id: "b1", nodeId: mintNodeId("n1"), tmuxSession: mintSessionName(SEAT), tmuxWindow: null, tmuxPane: null, updatedAt: timeTextOf(""), cwd: "/project" };
    await adapter.launchHarness(binding, { name: mintSessionName(name), ...extra });
    const calls = sendText.mock.calls;
    return must(calls[calls.length - 1])[1];
  }
  const HOSTILE_NAME = "x; touch /tmp/owned";

  it("fresh launch: a name that is more than one word is one quoted word after --name", async () => {
    expect(await sentOf(HOSTILE_NAME)).toMatch(/ --session-id sess-1 --name='x; touch \/tmp\/owned'$/);
  });
  it("resume launch: the same", async () => {
    expect(await sentOf(HOSTILE_NAME, { resumeToken: "tok-1" })).toMatch(/ --resume 'tok-1' --name='x; touch \/tmp\/owned'$/);
  });
  it("fork launch: the same", async () => {
    expect(await sentOf(HOSTILE_NAME, { forkSource: { kind: "native_id", value: "parent-1" } })).toMatch(/ --fork-session --session-id sess-1 --name='x; touch \/tmp\/owned'$/);
  });
  it("control: a canonical name stays bare, as the neighbouring launch pins expect", async () => {
    expect(await sentOf(SEAT)).toMatch(/ --session-id sess-1 --name=exec-cos@eztrack$/);
  });
  it("a name that starts with = is quoted (zsh would rewrite =ls to /bin/ls)", async () => {
    expect(await sentOf("=ls")).toMatch(/ --name='=ls'$/);
  });
});

describe("shellWord is a shell word for zsh and sh (OF-114)", () => {
  it("quotes a value that starts with =, and keeps = inside a word", () => {
    expect(shellWord("=ls")).toBe("'=ls'");
    expect(shellWord("a=b")).toBe("a=b");
    expect(shellWord("dev-impl@rig-1")).toBe("dev-impl@rig-1");
    expect(shellWord("a b")).toBe("'a b'");
  });

  const zsh = ["/bin/zsh", "/usr/bin/zsh"].find((z) => fs.existsSync(z));
  it.skipIf(!zsh)("run for real under zsh: a name starting with = reaches the command as itself, not as a path", () => {
    // `zsh -fc 'echo =ls'` prints the path of ls (EQUALS expansion); the quoted word prints =ls.
    const out = execFileSync(must(zsh), ["-fc", `printf '%s\\n' ${shellWord("=ls")}`], { encoding: "utf8" });
    expect(out).toBe("=ls\n");
    // Positive control: the unquoted form is rewritten, so the row above can fail.
    const unquoted = execFileSync(must(zsh), ["-fc", "printf '%s\\n' =ls"], { encoding: "utf8" });
    expect(unquoted).not.toBe("=ls\n");
  });
});
