import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { daemonHomeForClaudeConfigDir } from "../src/domain/claude-config-dir.js";
import { nativeClaudeFlag, NATIVE_CLAUDE_ENV } from "../src/domain/native-claude-setting.js";
import { claudeAuthReaderEnv, claudeAuthStatusReader } from "../src/domain/provider/claude-auth-status-reader.js";
import type { ClaudeAuthStatusRequest, RunClaudeAuthStatus } from "../src/domain/provider/claude-auth-status-run.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";

/**
 * workspaces-ilu0, slice 2 (HEX-005): the three Claude files of the domain ask the host for the environment. They read no `process.env` of their own.
 * Every row sets the PROCESS environment to a value that differs from the HOST's, so a read of the wrong one shows.
 */
afterEach(() => { vi.unstubAllEnvs(); });

describe("the Claude auth status reader's child environment is the host's", () => {
  function binWithClaude(): string {
    const bin = mkdtempSync(nodePath.join(tmpdir(), "ilu0b-bin-"));
    const claude = nodePath.join(bin, "claude");
    writeFileSync(claude, "#!/bin/sh\n");
    chmodSync(claude, 0o755);
    return bin;
  }
  const loggedIn = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "a@b.c", orgId: "o", orgName: "O", subscriptionType: "max" });

  it("finds the executable on the host's PATH and builds the child environment from the host's variables", async () => {
    const bin = binWithClaude();
    vi.stubEnv("ILU0B_PROBE", "from-process");
    let seen: ClaudeAuthStatusRequest | null = null;
    const run: RunClaudeAuthStatus = (request) => { seen = request; return Promise.resolve({ code: 0, stdout: loggedIn, timedOut: false }); };
    const host = fixedHostEnvironment({ environment: { PATH: bin, ILU0B_PROBE: "from-host" } });
    const answer = await claudeAuthStatusReader(run, host, { now: () => "t" })();
    expect(answer.ok).toBe(true);
    const request = seen as ClaudeAuthStatusRequest | null;
    expect(request?.file).toBe(nodePath.join(bin, "claude"));
    expect(request?.env.ILU0B_PROBE).toBe("from-host");
  });

  it("a host whose PATH holds no claude executable answers binary_not_found, whatever the process PATH holds", async () => {
    vi.stubEnv("PATH", binWithClaude());
    const run: RunClaudeAuthStatus = () => Promise.resolve({ code: 0, stdout: loggedIn, timedOut: false });
    const answer = await claudeAuthStatusReader(run, fixedHostEnvironment({ environment: { PATH: "/nowhere-ilu0b" } }), { now: () => "t" })();
    expect(answer.ok ? "ok" : answer.reason).toBe("binary_not_found");
  });

  it("the host is asked at each read, not once at creation", async () => {
    const bin = binWithClaude();
    const environment: Record<string, string | undefined> = { PATH: "/nowhere-ilu0b" };
    const run: RunClaudeAuthStatus = () => Promise.resolve({ code: 0, stdout: loggedIn, timedOut: false });
    const read = claudeAuthStatusReader(run, fixedHostEnvironment({ environment }), { now: () => "t" });
    expect((await read()).ok).toBe(false);
    environment.PATH = bin;
    expect((await read()).ok).toBe(true);
  });

  it("claudeAuthReaderEnv takes its base from the caller", () => {
    expect(claudeAuthReaderEnv({ home: "/h" }, { KEEP: "k" })).toEqual({ KEEP: "k", HOME: "/h", DISABLE_AUTOUPDATER: "1" });
  });
});

describe("the daemon's HOME for a seat's Claude config home is the host's", () => {
  it("is the HOME of the environment it is given", () => {
    vi.stubEnv("HOME", "/process/home");
    expect(daemonHomeForClaudeConfigDir({ HOME: "/host/home" })).toBe("/host/home");
    expect(daemonHomeForClaudeConfigDir({})).toBeUndefined();
  });
});

describe("the native Claude flag reads the host's override", () => {
  const store = (reads: { n: number }) => ({ configPath: "/nonexistent/ilu0b.json", resolveOne: () => { reads.n++; return { value: true }; } });

  it("a change in the host's override reaches the next read; a change in the process environment does not", () => {
    const reads = { n: 0 };
    const environment: Record<string, string | undefined> = {};
    const flag = nativeClaudeFlag(store(reads), fixedHostEnvironment({ environment }));
    expect([flag(), flag(), reads.n]).toEqual([true, true, 1]);
    vi.stubEnv(NATIVE_CLAUDE_ENV, "false");
    flag();
    expect(reads.n).toBe(1);
    environment[NATIVE_CLAUDE_ENV] = "false";
    flag();
    expect(reads.n).toBe(2);
  });
});
