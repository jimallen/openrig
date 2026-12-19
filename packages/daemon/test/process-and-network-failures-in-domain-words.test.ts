// workspaces-ca02.6: a failed program start, an unreadable process table, an unreadable cwd and a failed /healthz fetch are
// decided in the domain's words. The node adapters map the platform's codes once; the domain reads no errno, and an unknown
// code takes the answer that refuses or fails closed. Each row imports its module itself, so at a base without the change
// every row fails on its own.
import { spawn } from "node:child_process";
import { TMUX_CLIENT_ENV_KEYS } from "../src/adapters/tmux-server.js";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { AppServerRequest, AppServerScript } from "../src/domain/provider/codex/codex-app-server-conversation.js";
import type { ProcessAncestryNode } from "../src/domain/worktree/worktree-process-classification.js";
import { parseInstant } from "../src/domain/time-values.js";

const programStart = () => import("../src/adapters/node-program-start.js");
const claudeReader = () => import("../src/domain/provider/claude-auth-status-reader.js");
const claudeRun = () => import("../src/adapters/node-claude-auth-status.js");
const codexReader = () => import("../src/domain/provider/codex-usage-reader.js");
const codexServer = () => import("../src/adapters/node-codex-app-server.js");
const lineage = () => import("../src/domain/native-process-lineage.js");
const processTable = () => import("../src/domain/process-table.js");
const classification = () => import("../src/domain/worktree/worktree-process-classification.js");
const probes = () => import("../src/domain/crash/crash-cart-probes.js");
const probesAdapter = () => import("../src/adapters/node-crash-cart-probes.js");
const detect = () => import("../src/domain/crash/crash-cart-detect.js");

const MISSING = "/nonexistent-ca02-6/program";
const errno = (code: string, message = `failed ${code}`) => Object.assign(new Error(message), { code });
/** The error a real spawn of a missing executable (MISSING, spelled as a literal so the scoped-delete census can read the command word) emits. */
const realSpawnError = () => new Promise<Error>((resolve) => {
  spawn("/nonexistent-ca02-6/program", [], { stdio: "ignore" }).once("error", resolve);
});
const domainSource = (path: string) => readFileSync(new URL(`../src/domain/${path}`, import.meta.url), "utf8");

describe("a failed program start, mapped once by the adapter", () => {
  it("ENOENT is not_installed, with the errno for the message", async () => {
    expect((await programStart()).programStartFailureOf(errno("ENOENT"))).toEqual({ kind: "not_installed", detail: "ENOENT" });
  });
  it("EACCES is could_not_start", async () => {
    expect((await programStart()).programStartFailureOf(errno("EACCES"))).toEqual({ kind: "could_not_start", detail: "EACCES" });
  });
  it("an unknown code is could_not_start, never not_installed", async () => {
    expect((await programStart()).programStartFailureOf(errno("EWHATEVER"))).toEqual({ kind: "could_not_start", detail: "EWHATEVER" });
  });
  it("an Error with no code is could_not_start, with its message", async () => {
    expect((await programStart()).programStartFailureOf(new Error("no such thing"))).toEqual({ kind: "could_not_start", detail: "no such thing" });
  });
  it("a thrown non-Error carries no errno, even one shaped like ENOENT", async () => {
    expect((await programStart()).programStartFailureKindOf({ code: "ENOENT" })).toBe("could_not_start");
  });
  it("a real spawn of a missing executable is not_installed", async () => {
    expect((await programStart()).programStartFailureKindOf(await realSpawnError())).toBe("not_installed");
  });
});

describe("the Claude auth-status reader decides on the start failure's kind", () => {
  const files = { isExecutableFile: () => true };
  const host = { environment: () => ({ PATH: "/opt/ca02-6-bin" }), terminalClientVariables: () => TMUX_CLIENT_ENV_KEYS };
  const T = parseInstant("2026-01-01T00:00:00.000Z");
  const readerWith = async (startFailure: { kind: "not_installed" | "could_not_start"; detail: string }, timedOut = false) =>
    (await claudeReader()).claudeAuthStatusReader(() => Promise.resolve({ code: null, stdout: "", startFailure, timedOut }), host, files, { clock: { now: () => T } })();

  it("not_installed answers binary_not_found", async () => {
    expect(await readerWith({ kind: "not_installed", detail: "ENOENT" })).toMatchObject({ ok: false, reason: "binary_not_found" });
  });
  it("not_installed answers binary_not_found even when the bound also passed", async () => {
    expect(await readerWith({ kind: "not_installed", detail: "ENOENT" }, true)).toMatchObject({ ok: false, reason: "binary_not_found" });
  });
  it("could_not_start answers auth_status_failed, naming the detail", async () => {
    expect(await readerWith({ kind: "could_not_start", detail: "EACCES" })).toEqual({ ok: false, at: T, reason: "auth_status_failed", detail: "claude auth status could not run (EACCES)" });
  });
  it("the detail never decides: could_not_start whose detail reads ENOENT is still auth_status_failed", async () => {
    expect(await readerWith({ kind: "could_not_start", detail: "ENOENT" })).toEqual({ ok: false, at: T, reason: "auth_status_failed", detail: "claude auth status could not run (ENOENT)" });
  });
  it("the node run reports a missing executable as not_installed", async () => {
    const run = await (await claudeRun()).nodeRunClaudeAuthStatus({ file: MISSING, env: { PATH: "/nonexistent-ca02-6" }, timeoutMs: 5_000, graceMs: 200 });
    expect(run.startFailure).toEqual({ kind: "not_installed", detail: "ENOENT" });
    expect(run).not.toHaveProperty("error");
  });
});

describe("the Codex usage reader decides on the spawn failure's cause", () => {
  const T = parseInstant("2026-01-01T00:00:00.000Z");
  const readWith = async (cause: "not_installed" | "could_not_start") => {
    const conversation = {
      converse<T>(_request: AppServerRequest, script: AppServerScript<T>): Promise<T> {
        return Promise.resolve(script.onEnd({ kind: "spawn_failed", cause, message: "spawn codex EFAKE" }));
      },
    };
    return (await codexReader()).codexUsageReader(conversation, { clock: { now: () => T } })();
  };
  it("not_installed answers binary_not_found", async () => {
    expect(await readWith("not_installed")).toMatchObject({ ok: false, reason: "binary_not_found" });
  });
  it("could_not_start answers spawn_failed with the message", async () => {
    expect(await readWith("could_not_start")).toEqual({ ok: false, at: T, reason: "spawn_failed", detail: "codex app-server could not start: spawn codex EFAKE" });
  });
  it("the node app-server reports a missing codex as cause not_installed, with no errno on the answer", async () => {
    const end = await (await codexServer()).createNodeCodexAppServer().converse(
      { args: ["app-server"], env: { PATH: "/nonexistent-ca02-6" }, deadlineMs: 5_000, graceMs: 200, maxOutputBytes: 1024 },
      { start: () => undefined, onResponse: () => undefined, onEnd: (e) => e },
    );
    expect(end).toMatchObject({ kind: "spawn_failed", cause: "not_installed" });
    expect(end).not.toHaveProperty("code");
  });
});

describe("the process-table log line reads no platform code", () => {
  const warned = async (site: string, err: unknown) => {
    const warn = vi.fn<(message: string) => void>();
    (await lineage()).reportProcessTableFailure(site, err, warn);
    expect(warn).toHaveBeenCalledTimes(1);
    return String(warn.mock.calls[0]?.[0]);
  };
  it("a real spawn failure is logged by its own message, which names the errno", async () => {
    const err = await realSpawnError();
    const line = await warned("ca02-6.spawn", err);
    expect(line).toContain(`could not read the process table: ${err.message}.`);
    expect(err.message).toContain("ENOENT");
    expect(line).not.toContain("ENOENT: spawn");
  });
  it("a domain error is logged by its message, without its code in front", async () => {
    const { ProcessTableTooLargeError } = await processTable();
    const err = new ProcessTableTooLargeError("process table read", 10);
    const line = await warned("ca02-6.too-large", err);
    expect(line).toContain(`could not read the process table: ${err.message}.`);
    expect(line).not.toContain("PROCESS_TABLE_TOO_LARGE");
  });
});

describe("an unreadable cwd is classified on its cause, never an errno", () => {
  const systemChain: Map<number, ProcessAncestryNode> = new Map([
    [1, { pid: 1, ppid: 0, uid: 0, command: "systemd" }],
    [1066200, { pid: 1066200, ppid: 1, uid: 0, command: "sshd" }],
    [1066223, { pid: 1066223, ppid: 1066200, uid: 1000, command: "sshd" }],
  ]);
  const zombie: Map<number, ProcessAncestryNode> = new Map([[10511, { pid: 10511, ppid: 1, uid: 501, state: "Z", command: "<defunct>" }]]);

  it("permission_denied walks the ancestry", async () => {
    expect((await classification()).classifyUnreadableCwdProcess({
      pid: 1066223, cause: { kind: "permission_denied" }, currentUid: 1000, openrigRootPids: new Set([500]), readNode: (p) => systemChain.get(p) ?? null,
    }).kind).toBe("unrelated_system_process");
  });
  it("no_cwd_reported recognises an exited zombie", async () => {
    expect((await classification()).classifyUnreadableCwdProcess({
      pid: 10511, cause: { kind: "no_cwd_reported" }, currentUid: 501, openrigRootPids: new Set([1099]), readNode: (p) => zombie.get(p) ?? null,
    })).toEqual({ kind: "exited_zombie_process", reason: "pid 10511 (<defunct>) is an exited zombie (state Z) with no cwd" });
  });
  it("permission_denied never takes the zombie short-cut", async () => {
    expect((await classification()).classifyUnreadableCwdProcess({
      pid: 10511, cause: { kind: "permission_denied" }, currentUid: 501, openrigRootPids: new Set([1099]), readNode: (p) => zombie.get(p) ?? null,
    }).kind).toBe("unclassified");
  });
  it("an unrecognised cause is unclassified, even on a chain permission_denied would clear", async () => {
    const verdict = (await classification()).classifyUnreadableCwdProcess({
      pid: 1066223, cause: { kind: "unrecognised", detail: "EIO" }, currentUid: 1000, openrigRootPids: new Set([500]), readNode: (p) => systemChain.get(p) ?? null,
    });
    expect(verdict.kind).toBe("unclassified");
    expect(verdict.reason).toContain("EIO");
  });
});

describe("a failed /healthz fetch, read once by the adapter (fail closed: only a refused connection is connection_refused)", () => {
  const refused = () => errno("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:1");
  const fetchFailed = (cause: unknown) => Object.assign(new TypeError("fetch failed"), { cause });
  const emptyAggregate = () => Object.assign(new AggregateError([]), { code: "ECONNREFUSED" });
  const read = async (rejection: unknown) => (await probesAdapter()).healthzFetchFailureOf(rejection);

  it("a refused connect attempt is connection_refused", async () => {
    expect(await read(refused())).toBe("connection_refused");
  });
  it("a refused attempt behind fetch failed's cause is connection_refused", async () => {
    expect(await read(fetchFailed(refused()))).toBe("connection_refused");
  });
  it("an aggregate of refused attempts is connection_refused", async () => {
    expect(await read(fetchFailed(new AggregateError([refused(), refused()])))).toBe("connection_refused");
  });
  it("an unknown code is unresolved", async () => {
    expect(await read(fetchFailed(errno("EWHATEVER")))).toBe("unresolved");
  });
  it("a mixed chain (refused and timed out) is unresolved", async () => {
    expect(await read(fetchFailed(new AggregateError([refused(), errno("ETIMEDOUT")])))).toBe("unresolved");
  });
  it("a mixed chain (refused and code-less) is unresolved", async () => {
    expect(await read(fetchFailed(new AggregateError([refused(), new Error("no code")])))).toBe("unresolved");
  });
  it("an empty chain (errors: [], no cause) is unresolved whatever its own code says", async () => {
    expect(await read(emptyAggregate())).toBe("unresolved");
  });
  it("an empty chain behind fetch failed's cause is unresolved whatever its own code says", async () => {
    expect(await read(fetchFailed(emptyAggregate()))).toBe("unresolved");
  });
  it("an empty chain beside a refused attempt is unresolved", async () => {
    expect(await read(fetchFailed(new AggregateError([refused(), emptyAggregate()])))).toBe("unresolved");
  });
  it("a rejection that is no error at all is unresolved", async () => {
    expect(await read(undefined)).toBe("unresolved");
    expect(await read({})).toBe("unresolved");
  });
});

describe("the domain decides on the fetch failure's words", () => {
  it("connection_refused is refused; unresolved is timeout", async () => {
    const { probeResultOf } = await probes();
    expect(probeResultOf("connection_refused")).toBe("refused");
    expect(probeResultOf("unresolved")).toBe("timeout");
  });
  it("probeHealthz answers from the port's reading, not from the rejection's code", async () => {
    const { probeHealthz } = await probes();
    const rejecting = () => Promise.reject(errno("ECONNREFUSED"));
    expect(await probeHealthz("http://x/healthz", { requestHealth: rejecting, fetchFailureOf: () => "unresolved", timeoutMs: 500 })).toEqual({ result: "timeout" });
    expect(await probeHealthz("http://x/healthz", { requestHealth: () => Promise.reject(errno("ETIMEDOUT")), fetchFailureOf: () => "connection_refused", timeoutMs: 500 })).toEqual({ result: "refused" });
  });
  const verdictFor = async (rejection: Error) => {
    const { probeHealthz } = await probes();
    const { healthzFetchFailureOf } = await probesAdapter();
    return (await detect()).classifyDaemonState({
      openrigHome: "/nonexistent-ca02-6",
      readDaemonJson: () => undefined,
      isProcessAlive: () => false,
      probeHealthz: (url) => probeHealthz(url, { requestHealth: () => Promise.reject(rejection), fetchFailureOf: healthzFetchFailureOf, timeoutMs: 500 }),
    });
  };
  it("a refused chain with no live daemon is down (the answer that offers RESTORE)", async () => {
    const refusedBehindFetch = Object.assign(new TypeError("fetch failed"), { cause: errno("ECONNREFUSED") });
    expect((await verdictFor(refusedBehindFetch)).state).toBe("down");
  });
  it("an empty chain never offers RESTORE: the daemon stays unverified, never down", async () => {
    const emptyBehindFetch = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new AggregateError([]), { code: "ECONNREFUSED" }) });
    expect((await verdictFor(emptyBehindFetch)).state).toBe("unverified");
  });
});

describe("the domain files of this slice read no platform code", () => {
  const files = [
    "program-start.ts",
    "provider/claude-auth-status-run.ts",
    "provider/claude-auth-status-reader.ts",
    "provider/codex-usage-reader.ts",
    "provider/codex/codex-app-server-conversation.ts",
    "native-process-lineage.ts",
    "worktree/worktree-process-classification.ts",
    "crash/crash-cart-probes.ts",
  ];
  it.each(files)("%s names no ErrnoException and no errno or platform-code literal", (file) => {
    const text = domainSource(file);
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toMatch(/ErrnoException/);
    expect(text).not.toMatch(/["'`](E[A-Z]{3,}|LSOF_NO_CWD)["'`]/);
  });
});
