// workspaces-pna8: `rig send --host <http host> --verify` runs the same pane-effect check as a local send, against the
// remote daemon: one capture, the one guarded Enter (submitOnly) when this send's text is staged, and one recheck, all
// through the host's HTTP route. A send whose effect is unresolved (still staged, the Enter refused, or unconfirmed)
// never prints "Sent to", and its JSON says ok false with exit 76. A capture the remote cannot answer leaves the effect
// unchecked, never cleared. Driven through the real send command against a stub remote client (no daemon, no network).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";
import { must } from "./helpers/must.js";
import { sendCommand, type SendDeps } from "../src/commands/send.js";
import { DaemonConnectionError, DaemonTimeoutError } from "../src/client.js";
import type { HostRegistryLoadResult } from "../src/host-registry.js";

const REMOTE = "http://vps-b:7433";
const REGISTRY: HostRegistryLoadResult = { ok: true, registry: { hosts: [{ id: "vps-b", transport: "http", url: REMOTE }] } };
const STAGED_PANE = "❯ hello there\n  ⏵⏵ accept edits on (shift+tab to cycle)";
const CLEARED_PANE = "· processing: hello there\n❯ \n  ⏵⏵ accept edits on (shift+tab to cycle)";
// pna8 N1 (verify-qa, rebase review): JSON carries the refusal's what_to_do byte for byte; the human line may trim it.
const SPACED_WHAT_TO_DO = "  Fixture: connect to the trusted tailnet.  ";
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
      if (session === "guided-capture") return { status: 200, data: { error: "fixture: capture needs admission", what_to_do: "fixture: admit this host" } };
      if (session === "guided-spaced") return { status: 403, data: { error: "outside_tailnet", what_to_do: SPACED_WHAT_TO_DO } };
      if (session === "paneless-capture") return { status: 200, data: { ok: true } };
      if (session === "not-staged") return { status: 200, data: { ok: true, content: CLEARED_PANE } };
      if (session === "rendered-unconfirmed") return { status: 200, data: { ok: true, content: CLEARED_PANE } };
      if (seen === 1) return { status: 200, data: { ok: true, sessionName: session, content: STAGED_PANE } };
      if (session === "still-staged") return { status: 200, data: { ok: true, sessionName: session, content: STAGED_PANE } };
      if (session === "refused-recheck") return { status: 403, data: { error: "unauthorized", what_to_do: RECHECK_WHAT_TO_DO } };
      return { status: 200, data: { ok: true, sessionName: session, content: CLEARED_PANE } };
    }
    if (call.path === "/api/transport/send" && call.body["submitOnly"] === true) {
      if (session === "refused-submit") return { status: 409, data: { error: "fixture: submit refused" } };
      if (session === "guided-refused-submit") return { status: 403, data: { error: "outside_tailnet", what_to_do: "fixture: admit guarded submit" } };
      if (session === "unanswered-submit") throw new DaemonTimeoutError("request timed out after 45000ms");
      // 43k2.54 F1: the remote accepted the Enter but cannot say whether it landed (HTTP 202, ok false).
      if (session === "unknown-submit") return { status: 202, data: { ok: false, sessionName: session, reason: "delivery_outcome_unknown", error: "fixture: input may have landed" } };
      return { status: 200, data: { ok: true, sessionName: session } };
    }
    if (call.path === "/api/transport/send") {
      const promptInteraction = session === "prompt-enter-sent" ? "enter-sent" : session === "prompt-unverified" ? "unverified" : undefined;
      if (session === "rendered-unconfirmed") return { status: 200, data: { ok: true, sessionName: session, verified: false, outcome: "rendered-unconfirmed" } };
      if (session === "unknown-outcome") return { status: 202, data: { ok: false, sessionName: session, reason: "delivery_outcome_unknown", error: "fixture: input may have landed" } };
      return { status: 200, data: { ok: true, sessionName: session, verified: true, outcome: "delivered", ...(promptInteraction ? { promptInteraction } : {}) } };
    }
    throw new Error(`no fixture for ${call.url} ${call.path}`);
  };
  const clientFactory = (url: string) => asDaemonClient({
    post: (path: string, body?: unknown) => {
      const call: Call = { url, path, body: (body ?? {}) as Record<string, unknown> };
      calls.push(call);
      // A fixture that throws (connection refused, timeout) rejects, as the real client's request does.
      return new Promise<{ status: number; data: Record<string, unknown> }>((resolve) => { resolve(answer(call)); });
    },
    get: (path: string) => Promise.reject(new Error(`no GET fixture for ${url} ${path}`)),
  });
  const deps: SendDeps = {
    lifecycleDeps: asLifecycleDeps({ exists: () => false }),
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
  it("still staged after the one Enter: no Sent to, says still staged, exit 76 (human)", async () => {
    const r = remote();
    const out = await run(r.deps, ["still-staged", "hello there", "--verify"]);
    expect(out.stdout).not.toMatch(/^Sent to/m);
    expect(out.stdout).toContain("Typed to still-staged, still staged (not submitted)");
    expect(out.stdout).not.toMatch(/Effect: UNCHECKED/);
    expect(out.exitCode).toBe(76);
  });

  it("still staged (JSON): ok false everywhere, outcome staged-not-consumed, the effect carried, exit 76", async () => {
    const r = remote();
    const out = await run(r.deps, ["still-staged", "hello there", "--verify", "--json"]);
    const env = envelope(out.stdout);
    expect(resultOf(env).ok).toBe(false);
    expect(resultOf(env).data).toMatchObject({ ok: false, verified: false, outcome: "staged-not-consumed" });
    expect(env["effectCheck"]).toMatchObject({ checked: true, state: "staged", remedy: "submitted-still-staged" });
    expect(out.exitCode).toBe(76);
  });

  it("the one Enter refused by the remote: no Sent to, the refusal named, exit 76; JSON ok false", async () => {
    const human = await run(remote().deps, ["refused-submit", "hello there", "--verify"]);
    expect(human.stdout).not.toMatch(/^Sent to/m);
    expect(human.stdout).toContain("was refused (fixture: submit refused)");
    expect(human.exitCode).toBe(76);
    const json = await run(remote().deps, ["refused-submit", "hello there", "--verify", "--json"]);
    const env = envelope(json.stdout);
    expect(resultOf(env).ok).toBe(false);
    expect(resultOf(env).data).toMatchObject({ ok: false, outcome: "staged-not-consumed" });
    expect(env["effectCheck"]).toMatchObject({ remedy: "submit-refused" });
    expect(json.exitCode).toBe(76);
  });

  it("a recheck the remote refuses: Submitted, unconfirmed, with its what_to_do; JSON submit-unconfirmed; exit 76", async () => {
    const human = await run(remote().deps, ["refused-recheck", "hello there", "--verify"]);
    expect(human.stdout).not.toMatch(/^Sent to/m);
    expect(human.stdout).toContain("Submitted to refused-recheck, unconfirmed");
    expect(human.stdout).toContain(`what to do: ${RECHECK_WHAT_TO_DO}`);
    expect(human.exitCode).toBe(76);
    const json = await run(remote().deps, ["refused-recheck", "hello there", "--verify", "--json"]);
    expect(resultOf(envelope(json.stdout)).data).toMatchObject({ ok: false, outcome: "submit-unconfirmed" });
    expect(json.exitCode).toBe(76);
  });

  it("an Enter that got no answer (timeout): unconfirmed, never refused or cleared; exit 76; JSON submit-unconfirmed", async () => {
    const human = await run(remote().deps, ["unanswered-submit", "hello there", "--verify"]);
    expect(human.stdout).not.toMatch(/^Sent to/m);
    expect(human.stdout).toContain("Submitted to unanswered-submit, unconfirmed");
    expect(human.stdout).toMatch(/no answer came back/);
    expect(human.stdout).not.toMatch(/was refused|left the prompt\./);
    expect(human.exitCode).toBe(76);
    const json = await run(remote().deps, ["unanswered-submit", "hello there", "--verify", "--json"]);
    const env = envelope(json.stdout);
    expect(resultOf(env).data).toMatchObject({ ok: false, outcome: "submit-unconfirmed" });
    expect(env["effectCheck"]).toMatchObject({ remedy: "submit-unanswered" });
    expect(json.exitCode).toBe(76);
  });

  it("43k2.54 F1: an Enter the remote accepted without confirming (HTTP 202, ok false) is unanswered, never cleared; exit 76", async () => {
    const human = await run(remote().deps, ["unknown-submit", "hello there", "--verify"]);
    expect(human.stdout).not.toMatch(/^Sent to/m);
    expect(human.stdout).toContain("Submitted to unknown-submit, unconfirmed");
    expect(human.exitCode).toBe(76);
    const json = await run(remote().deps, ["unknown-submit", "hello there", "--verify", "--json"]);
    expect(envelope(json.stdout)["effectCheck"]).toMatchObject({ remedy: "submit-unanswered", detail: "fixture: input may have landed" });
    expect(json.exitCode).toBe(76);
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

  // pna8 review F1 (verify-qa): with --verify, every effect the check could not establish is one the remote cannot confirm,
  // so it is no success: its own first line naming why, no "Sent to", no transport verdict shown as if it were one, exit 1,
  // and JSON ok false with the same verdict. One row per producer of an unchecked effect on this path (classifyDeliveryEffect
  // and detectStagedAtPrompt): the capture unreadable (an error status; no connection) or paneless,
  // and explicit interaction by the flag or by either disposition the remote reports.
  const UNCHECKED: [string, string, string[], RegExp][] = [
    ["a capture the remote answers with an error", "unreadable-capture", [], /\(capture failed: pane gone\)/],
    ["a remote unreachable for the capture", "unreachable-capture", [], /\(capture on vps-b: .*ECONNREFUSED.*\)/],
    ["a capture answer with no pane", "paneless-capture", [], /\(capture on vps-b: no pane in the answer\)/],
    ["--dangerously-interact", "dangerous", ["--dangerously-interact", "--reason", "fixture: answer a prompt"], /\(explicit interaction \(not reported by the daemon\);/],
    ["a remote that reports the prompt answered (enter-sent)", "prompt-enter-sent", [], /\(explicit interaction \(enter-sent\);/],
    ["a remote that reports the prompt answer unverified", "prompt-unverified", [], /\(explicit interaction \(unverified\);/],
  ];
  it.each(UNCHECKED)("%s: effect unconfirmed, never Sent to, exit 1; JSON ok false and agrees; no Enter", async (_what, session, extra, why) => {
    const r = remote();
    const out = await run(r.deps, [session, "hello there", "--verify", ...extra]);
    expect(out.stdout).not.toMatch(/^Sent to/m);
    expect(out.stdout).not.toMatch(/^Verified: yes|^Delivery: delivered|Remedy:|left the prompt\./m);
    const first = new RegExp(`^Delivered to ${session} by transport, effect unconfirmed — the check could not establish whether the text was submitted `
      + `\\(.*\\); whether it left the prompt is UNKNOWN\\. Do not resend; inspect with .*rig capture ${session} --host vps-b`, "m");
    expect(out.stdout).toMatch(first);
    expect(out.stdout.split("\n").find((l) => l.startsWith("Delivered to"))).toMatch(why);
    expect(out.exitCode).toBe(1);
    expect(r.calls.filter((c) => c.body["submitOnly"] === true)).toEqual([]);
    const j = remote();
    const json = await run(j.deps, [session, "hello there", "--verify", "--json", ...extra]);
    const env = envelope(json.stdout);
    expect(resultOf(env)).toMatchObject({ ok: false, data: { ok: false, verified: false, outcome: "effect-unconfirmed" } });
    const effect = env["effectCheck"] as { checked: boolean; why: string };
    expect(Object.keys(effect).sort()).toEqual(["checked", "why"]);
    expect(effect.checked).toBe(false);
    expect(`(${effect.why})`).toMatch(why);
    expect(json.exitCode).toBe(1);
  });

  // pna8 rebase onto g6os, ruling A (exec-cos, 2026-12-05): a guided capture refusal (the answer carries what_to_do) is the
  // same verdict on both paths: capture-refused, g6os's refusal line, and the refusal's own next step printed after it.
  it("a guided capture answer (what_to_do): capture refused, its hint printed, never Sent to, exit 1; JSON capture-refused; no Enter", async () => {
    const r = remote();
    const out = await run(r.deps, ["guided-capture", "hello there", "--verify"]);
    expect(out.stdout).not.toMatch(/^Sent to|^Delivered to/m);
    expect(out.stdout).not.toMatch(/^Verified: yes|^Delivery: delivered|Remedy:/m);
    const lines = out.stdout.split("\n");
    const at = lines.findIndex((l) => l.startsWith("Delivery UNCONFIRMED — pane capture refused (fixture: capture needs admission); inspect "));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(lines[at + 1]).toBe("what to do: fixture: admit this host");
    expect(out.exitCode).toBe(1);
    expect(r.calls.filter((c) => c.body["submitOnly"] === true)).toEqual([]);
    const j = remote();
    const json = await run(j.deps, ["guided-capture", "hello there", "--verify", "--json"]);
    const env = envelope(json.stdout);
    expect(resultOf(env)).toMatchObject({ ok: false, data: { ok: false, verified: false, outcome: "capture-refused" } });
    expect(env["effectCheck"]).toEqual({ checked: false, why: "fixture: capture needs admission", whatToDo: "fixture: admit this host" });
    expect(json.exitCode).toBe(1);
  });

  it("pna8 N1: a guided refusal's what_to_do reaches JSON byte for byte; the human hint line is trimmed", async () => {
    const human = await run(remote().deps, ["guided-spaced", "hello there", "--verify"]);
    expect(human.stdout.split("\n")).toContain(`what to do: ${SPACED_WHAT_TO_DO.trim()}`);
    const json = await run(remote().deps, ["guided-spaced", "hello there", "--verify", "--json"]);
    const env = envelope(json.stdout);
    expect(resultOf(env)).toMatchObject({ ok: false, data: { outcome: "capture-refused" } });
    expect((env["effectCheck"] as { whatToDo?: unknown }).whatToDo).toBe(SPACED_WHAT_TO_DO);
    expect(json.exitCode).toBe(1);
  });

  it("hwzc: remote guarded-submit refusal preserves what_to_do in human and JSON output", async () => {
    const human = await run(remote().deps, ["guided-refused-submit", "hello there", "--verify"]);
    expect(human.stdout.split("\n")).toContain("what to do: fixture: admit guarded submit");
    expect(human.exitCode).toBe(76);
    const json = await run(remote().deps, ["guided-refused-submit", "hello there", "--verify", "--json"]);
    const env = envelope(json.stdout);
    expect(resultOf(env)).toMatchObject({ ok: false, data: { ok: false, verified: false, outcome: "staged-not-consumed" } });
    expect(env["effectCheck"]).toEqual({
      checked: true,
      state: "staged",
      remedy: "submit-refused",
      detail: "outside_tailnet",
      whatToDo: "fixture: admit guarded submit",
    });
    expect(json.exitCode).toBe(76);
  });

  // workspaces-fr8q item 1: every re-read the send tells the operator to run names the host it was given, so it reads the
  // remote pane and never this host's seat of the same name.
  it.each([
    ["guided-capture", /^Delivery UNCONFIRMED — pane capture refused/m],
    ["still-staged", /^Remedy: one guarded Enter submitted, but the text is STILL at the prompt/m],
    ["refused-submit", /^Remedy: the single guarded Enter \(submit path\) was refused/m],
    ["refused-recheck", /^Submitted to refused-recheck, unconfirmed — /m],
    ["unanswered-submit", /^Submitted to unanswered-submit, unconfirmed — /m],
    ["rendered-unconfirmed", /^Delivery: rendered-unconfirmed /m],
  ])("fr8q: %s, human: every inspect or confirm command names --host vps-b", async (session, shape) => {
    const r = await run(remote().deps, [session, "hello there", "--verify"]);
    expect(r.stdout).toMatch(shape);
    const commands = [...r.stdout.matchAll(/(?:[Ii]nspect(?: with)?|confirm with) \S*(rig capture [^`'"\s)]+[^`'")]*)/g)].map((m) => m[1] ?? "");
    expect(commands.length).toBeGreaterThan(0);
    for (const command of commands) expect(command.trim()).toBe(`rig capture ${session} --host vps-b`);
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
    const sent = String(must(r.calls[0], "calls[0]").body["text"]);
    const enter = must(r.calls[2], "calls[2]").body;
    expect(enter).toMatchObject({ session: "cleared", submitOnly: true, expectedStagedText: sent, expectedStagedLineCount: sent.split("\n").length });
    expect(enter).not.toHaveProperty("text");
  });

  it("--dangerously-interact with --verify sends no capture and no Enter (explicit interaction is never retried)", async () => {
    const r = remote();
    await run(r.deps, ["still-staged", "hello there", "--verify", "--dangerously-interact", "--reason", "fixture: answer a prompt"]);
    expect(r.calls.map((c) => c.path)).toEqual(["/api/transport/send"]);
  });
});

describe("43k2.54 F1: an http host send the remote accepted without confirming (HTTP 202, ok false)", () => {
  it("human: no Sent to, the unconfirmed verdict naming the remote pane, exit 1, and no pane check or Enter", async () => {
    const r = remote();
    const out = await run(r.deps, ["unknown-outcome", "hello", "--verify"]);
    expect(out.stdout).not.toMatch(/^Sent to/m);
    expect(out.stdout).toContain("Delivery UNCONFIRMED — the daemon accepted the send but cannot confirm it landed (delivery_outcome_unknown: fixture: input may have landed); inspect 'rig capture unknown-outcome --host vps-b' before any resend.");
    expect(out.exitCode).toBe(1);
    expect(r.calls.map((c) => c.path)).toEqual(["/api/transport/send"]);
  });

  it("--json: result ok false with the remote's reason, the unconfirmed guidance, exit 1", async () => {
    const out = await run(remote().deps, ["unknown-outcome", "hello", "--json"]);
    const env = envelope(out.stdout);
    expect(resultOf(env)).toMatchObject({ ok: false, data: { ok: false, reason: "delivery_outcome_unknown" } });
    expect(env["error"]).toMatchObject({
      fact: "delivery_outcome_unknown",
      consequence: "Delivery UNCONFIRMED — the remote daemon may have received and delivered the message.",
    });
    expect(out.exitCode).toBe(1);
  });
});
