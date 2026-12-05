// workspaces-pna8: `rig send --host <http host> --verify` runs the same pane-effect check as a local send, against the
// remote daemon: one capture, the one guarded Enter (submitOnly) when this send's text is staged, and one recheck, all
// through the host's HTTP route. A send whose effect is unresolved (still staged, the Enter refused, or unconfirmed)
// never prints "Sent to", and its JSON says ok false with exit 1. A capture the remote cannot answer leaves the effect
// unchecked, never cleared. Driven through the real send command against a stub remote client (no daemon, no network).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { sendCommand, type SendDeps } from "../src/commands/send.js";
import { DaemonConnectionError, DaemonTimeoutError } from "../src/client.js";
import type { HostRegistryLoadResult } from "../src/host-registry.js";

const REMOTE = "http://vps-b:7433";
const REGISTRY: HostRegistryLoadResult = { ok: true, registry: { hosts: [{ id: "vps-b", transport: "http", url: REMOTE }] } };
const STAGED_PANE = "❯ hello there\n  ⏵⏵ accept edits on (shift+tab to cycle)";
const CLEARED_PANE = "· processing: hello there\n❯ \n  ⏵⏵ accept edits on (shift+tab to cycle)";
const RECHECK_WHAT_TO_DO = "fixture: admit this host on vps-b, then run rig capture refused-recheck --host vps-b";

interface Call { url: string; path: string; body: Record<string, unknown> }

/** The remote's pane story, per seat: the first capture is the staged detector, the second the recheck. */
function remote(): { calls: Call[]; deps: SendDeps } {
  const calls: Call[] = [];
  const captures: Record<string, number> = {};
  const answer = (call: Call): { status: number; data: Record<string, unknown> } => {
    const named = call.body["session"];
    const session = typeof named === "string" ? named : "";
    if (call.path === "/api/transport/capture") {
      const seen = captures[session] = (captures[session] ?? 0) + 1;
      if (session === "unreadable-capture") return { status: 500, data: { error: "capture failed: pane gone" } };
      if (session === "unreachable-capture") throw new DaemonConnectionError("connect ECONNREFUSED vps-b:7433");
      if (session === "not-staged") return { status: 200, data: { ok: true, content: CLEARED_PANE } };
      if (seen === 1) return { status: 200, data: { ok: true, sessionName: session, content: STAGED_PANE } };
      if (session === "still-staged") return { status: 200, data: { ok: true, sessionName: session, content: STAGED_PANE } };
      if (session === "refused-recheck") return { status: 403, data: { error: "unauthorized", what_to_do: RECHECK_WHAT_TO_DO } };
      return { status: 200, data: { ok: true, sessionName: session, content: CLEARED_PANE } };
    }
    if (call.path === "/api/transport/send" && call.body["submitOnly"] === true) {
      if (session === "refused-submit") return { status: 409, data: { error: "fixture: submit refused" } };
      if (session === "unanswered-submit") throw new DaemonTimeoutError("request timed out after 45000ms");
      return { status: 200, data: { ok: true, sessionName: session } };
    }
    if (call.path === "/api/transport/send") return { status: 200, data: { ok: true, sessionName: session, verified: true, outcome: "delivered" } };
    throw new Error(`no fixture for ${call.url} ${call.path}`);
  };
  const clientFactory = (url: string) => ({
    post: (path: string, body?: unknown) => {
      const call: Call = { url, path, body: (body ?? {}) as Record<string, unknown> };
      calls.push(call);
      // A fixture that throws (connection refused, timeout) rejects, as the real client's request does.
      return new Promise<{ status: number; data: Record<string, unknown> }>((resolve) => { resolve(answer(call)); });
    },
    get: (path: string) => Promise.reject(new Error(`no GET fixture for ${url} ${path}`)),
  }) as never;
  const deps: SendDeps = {
    lifecycleDeps: { exists: () => false } as never,
    clientFactory,
    hostRegistryLoader: () => REGISTRY,
    crossHostRun: () => { throw new Error("ssh runner must not run for an http host"); },
  };
  return { calls, deps };
}

async function run(deps: SendDeps, args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number | undefined }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const origLog = console.log, origErr = console.error;
  console.log = (...a: unknown[]) => { stdout.push(a.map(String).join(" ")); };
  console.error = (...a: unknown[]) => { stderr.push(a.map(String).join(" ")); };
  process.exitCode = undefined;
  try {
    await sendCommand(deps).parseAsync(["--host", "vps-b", ...args], { from: "user" });
    return { stdout: stdout.join("\n"), stderr: stderr.join("\n"), exitCode: process.exitCode as number | undefined };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

const envelope = (stdout: string): Record<string, unknown> =>
  JSON.parse(stdout.split("\n").find((l) => l.trim().startsWith("{")) ?? "{}") as Record<string, unknown>;
const resultOf = (env: Record<string, unknown>) => env["result"] as { ok: boolean; data: Record<string, unknown> };

beforeEach(() => {
  vi.stubEnv("OPENRIG_SESSION_NAME", "relay@my-rig");
  vi.stubEnv("RIGGED_SESSION_NAME", "");
  process.exitCode = undefined;
});
afterEach(() => {
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

describe("pna8: an http host send with --verify runs the pane-effect check on the remote", () => {
  it("still staged after the one Enter: no Sent to, says still staged, exit 1 (human)", async () => {
    const r = remote();
    const out = await run(r.deps, ["still-staged", "hello there", "--verify"]);
    expect(out.stdout).not.toMatch(/^Sent to/m);
    expect(out.stdout).toContain("Typed to still-staged, still staged (not submitted)");
    expect(out.stdout).not.toMatch(/Effect: UNCHECKED/);
    expect(out.exitCode).toBe(1);
  });

  it("still staged (JSON): ok false everywhere, outcome staged-not-consumed, the effect carried, exit 1", async () => {
    const r = remote();
    const out = await run(r.deps, ["still-staged", "hello there", "--verify", "--json"]);
    const env = envelope(out.stdout);
    expect(resultOf(env).ok).toBe(false);
    expect(resultOf(env).data).toMatchObject({ ok: false, verified: false, outcome: "staged-not-consumed" });
    expect(env["effectCheck"]).toMatchObject({ checked: true, state: "staged", remedy: "submitted-still-staged" });
    expect(out.exitCode).toBe(1);
  });

  it("the one Enter refused by the remote: no Sent to, the refusal named, exit 1; JSON ok false", async () => {
    const human = await run(remote().deps, ["refused-submit", "hello there", "--verify"]);
    expect(human.stdout).not.toMatch(/^Sent to/m);
    expect(human.stdout).toContain("was refused (fixture: submit refused)");
    expect(human.exitCode).toBe(1);
    const json = await run(remote().deps, ["refused-submit", "hello there", "--verify", "--json"]);
    const env = envelope(json.stdout);
    expect(resultOf(env).ok).toBe(false);
    expect(resultOf(env).data).toMatchObject({ ok: false, outcome: "staged-not-consumed" });
    expect(env["effectCheck"]).toMatchObject({ remedy: "submit-refused" });
    expect(json.exitCode).toBe(1);
  });

  it("a recheck the remote refuses: Submitted, unconfirmed, with its what_to_do; JSON submit-unconfirmed; exit 1", async () => {
    const human = await run(remote().deps, ["refused-recheck", "hello there", "--verify"]);
    expect(human.stdout).not.toMatch(/^Sent to/m);
    expect(human.stdout).toContain("Submitted to refused-recheck, unconfirmed");
    expect(human.stdout).toContain(`what to do: ${RECHECK_WHAT_TO_DO}`);
    expect(human.exitCode).toBe(1);
    const json = await run(remote().deps, ["refused-recheck", "hello there", "--verify", "--json"]);
    expect(resultOf(envelope(json.stdout)).data).toMatchObject({ ok: false, outcome: "submit-unconfirmed" });
    expect(json.exitCode).toBe(1);
  });

  it("an Enter that got no answer (timeout): unconfirmed, never refused or cleared; exit 1; JSON submit-unconfirmed", async () => {
    const human = await run(remote().deps, ["unanswered-submit", "hello there", "--verify"]);
    expect(human.stdout).not.toMatch(/^Sent to/m);
    expect(human.stdout).toContain("Submitted to unanswered-submit, unconfirmed");
    expect(human.stdout).toMatch(/no answer came back/);
    expect(human.stdout).not.toMatch(/was refused|left the prompt\./);
    expect(human.exitCode).toBe(1);
    const json = await run(remote().deps, ["unanswered-submit", "hello there", "--verify", "--json"]);
    const env = envelope(json.stdout);
    expect(resultOf(env).data).toMatchObject({ ok: false, outcome: "submit-unconfirmed" });
    expect(env["effectCheck"]).toMatchObject({ remedy: "submit-unanswered" });
    expect(json.exitCode).toBe(1);
  });

  it("cleared by the one Enter: Sent to with the cleared remedy, exit 0; JSON keeps ok and carries the effect", async () => {
    const human = await run(remote().deps, ["cleared", "hello there", "--verify"]);
    expect(human.stdout).toMatch(/^Sent to cleared$/m);
    expect(human.stdout).toContain("Remedy: one guarded Enter submitted — the staged text left the prompt.");
    expect(human.exitCode).toBeUndefined();
    const json = await run(remote().deps, ["cleared", "hello there", "--verify", "--json"]);
    const env = envelope(json.stdout);
    expect(resultOf(env).ok).toBe(true);
    expect(env["effectCheck"]).toMatchObject({ checked: true, state: "staged", remedy: "submitted-cleared" });
    expect(json.exitCode).toBeUndefined();
  });

  it("not staged: Sent to with the remote verdict, no Enter sent, no effect line", async () => {
    const r = remote();
    const out = await run(r.deps, ["not-staged", "hello there", "--verify"]);
    expect(out.stdout).toMatch(/^Sent to not-staged$/m);
    expect(out.stdout).toContain("Verified: yes");
    expect(out.stdout).not.toMatch(/UNCHECKED|could not run|Remedy:/);
    expect(r.calls.filter((c) => c.body["submitOnly"] === true)).toEqual([]);
    expect(out.exitCode).toBeUndefined();
  });

  it("a capture the remote answers with an error: unchecked, says the check could not run, never cleared; no Enter", async () => {
    const r = remote();
    const out = await run(r.deps, ["unreadable-capture", "hello there", "--verify"]);
    expect(out.stdout).toContain("Note: the pane-effect check could not run (capture failed: pane gone); the verdict above is transport-level only.");
    expect(out.stdout).not.toMatch(/Remedy:|left the prompt/);
    expect(r.calls.filter((c) => c.body["submitOnly"] === true)).toEqual([]);
    const json = await run(remote().deps, ["unreadable-capture", "hello there", "--verify", "--json"]);
    expect(envelope(json.stdout)["effectCheck"]).toEqual({ checked: false, why: "capture failed: pane gone" });
  });

  it("a remote unreachable for the capture: unchecked with the connection error, never cleared; no Enter", async () => {
    const r = remote();
    const out = await run(r.deps, ["unreachable-capture", "hello there", "--verify"]);
    expect(out.stdout).toMatch(/Note: the pane-effect check could not run \(.*ECONNREFUSED.*\)/);
    expect(r.calls.filter((c) => c.body["submitOnly"] === true)).toEqual([]);
  });

  it("every check call goes to the remote host, never this host's daemon; the Enter is guarded by this send's text", async () => {
    const r = remote();
    await run(r.deps, ["cleared", "hello there", "--verify"]);
    expect(r.calls.map((c) => [c.url, c.path, c.body["submitOnly"] === true])).toEqual([
      [REMOTE, "/api/transport/send", false],
      [REMOTE, "/api/transport/capture", false],
      [REMOTE, "/api/transport/send", true],
      [REMOTE, "/api/transport/capture", false],
    ]);
    const sent = String(r.calls[0]!.body["text"]);
    const enter = r.calls[2]!.body;
    expect(enter).toMatchObject({ session: "cleared", submitOnly: true, expectedStagedText: sent, expectedStagedLineCount: sent.split("\n").length });
    expect(enter).not.toHaveProperty("text");
  });

  it("--dangerously-interact with --verify sends no capture and no Enter (explicit interaction is never retried)", async () => {
    const r = remote();
    await run(r.deps, ["still-staged", "hello there", "--verify", "--dangerously-interact", "--reason", "fixture: answer a prompt"]);
    expect(r.calls.map((c) => c.path)).toEqual(["/api/transport/send"]);
  });
});
