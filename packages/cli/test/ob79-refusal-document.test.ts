import { afterEach, describe, expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as refusal from "../src/daemon-refusal.js";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";

const originalExitCode = process.exitCode;
afterEach(() => { vi.restoreAllMocks(); process.exitCode = originalExitCode; });

// Look up the public contract dynamically so the test runs against the base,
// where the new entry point does not yet exist.
function render(body: unknown, partial?: Record<string, unknown>): boolean {
  const fn: unknown = Reflect.get(refusal, "printJsonRefusal");
  expect(typeof fn).toBe("function");
  return (fn as (body: unknown, partial?: Record<string, unknown>) => boolean)(body, partial);
}

describe("guided daemon refusal JSON contract", () => {
  it("provides a private daemon that distinguishes health from a guided refusal", async () => {
    const daemon = await guidedRefusalDaemon();
    try {
      const health = await fetch(`${daemon.url}/healthz`);
      const answer = await fetch(`${daemon.url}/api/example`);
      expect(health.status).toBe(200);
      expect(answer.status).toBe(403);
      expect(await answer.json()).toEqual(GUIDED_REFUSAL);
      expect(daemon.requests).toEqual(["GET /healthz", "GET /api/example"]);
    } finally { await daemon.close(); }
  });
  it("runs a child against the private daemon and captures its streams and exit", async () => {
    const daemon = await guidedRefusalDaemon();
    try {
      const fixture = join(daemon.home, "probe.cjs");
      await writeFile(fixture, 'fetch(process.env.OPENRIG_URL + "/api/probe").then(async r => { console.log(await r.text()); console.error("fixture diagnostic"); process.exitCode = r.status === 403 ? 7 : 0; });');
      const result = await daemon.run([], fixture);
      expect(result.exit).toBe(7);
      expect(JSON.parse(result.stdout)).toEqual(GUIDED_REFUSAL);
      expect(result.stderr).toBe("fixture diagnostic\n");
      expect(daemon.requests).toEqual(["GET /api/probe"]);
    } finally { await daemon.close(); }
  });
  it("prints one refusal document and the guidance, then fails", () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    expect(render({ error: "unauthorized", what_to_do: "Use the tailnet" })).toBe(true);
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toEqual({ ok: false, error: "unauthorized", what_to_do: "Use the tailnet" });
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr).toHaveBeenCalledWith("what to do: Use the tailnet");
    expect(process.exitCode).toBe(1);
  });

  it("preserves partial-result fields while keeping refusal fields authoritative", () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    const body = { error: "blocked", what_to_do: "Retry later" };
    const partial = { ok: true, error: "old", what_to_do: "old", nodes: ["one"] };
    expect(render(body, partial)).toBe(true);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toEqual({ ok: false, error: "blocked", what_to_do: "Retry later", nodes: ["one"] });
    expect(body).toEqual({ error: "blocked", what_to_do: "Retry later" });
    expect(partial.ok).toBe(true);
  });

  it("writes the refusal document through a custom writer when supplied without calling console.log", () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    const write = vi.fn<(line: string) => void>();
    expect(refusal.printJsonRefusal({ error: "outside_tailnet", what_to_do: "Join tailnet." }, { state: "unverified" }, write)).toBe(true);
    expect(stdout).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(write.mock.calls[0]?.[0]))).toEqual({
      state: "unverified",
      ok: false,
      error: "outside_tailnet",
      what_to_do: "Join tailnet.",
    });
    expect(stderr).toHaveBeenCalledWith("what to do: Join tailnet.");
    expect(process.exitCode).toBe(1);
  });

  it("keeps daemon details and uses a refusal code when none was supplied", () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    expect(render({ what_to_do: "Retry", why_it_matters: "not connected" })).toBe(true);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toEqual({ ok: false, error: "daemon_refusal", what_to_do: "Retry", why_it_matters: "not connected" });
  });

  it.each([null, {}, { error: "ordinary" }, { what_to_do: "  " }, { withheld_reason: "other" }])("leaves unguided responses alone: %j", (body) => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    process.exitCode = 0;
    expect(render(body)).toBe(false);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  it("treats withheld_reason cross-origin-redirect without what_to_do as guided refusal (printed once with token)", () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    const body = { error: "seat_credential_required", withheld_reason: "cross-origin-redirect" };
    const sentence = "The credential was not sent after a redirect to a different origin.";
    expect(refusal.refusalHintLine(body)).toBe(sentence);
    expect(refusal.refusalHintLines(body)).toEqual([sentence]);
    process.exitCode = 0;
    expect(refusal.printJsonRefusal(body)).toBe(true);
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toEqual({
      ok: false,
      error: "seat_credential_required",
      withheld_reason: "cross-origin-redirect",
    });
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr).toHaveBeenCalledWith(sentence);
    expect(process.exitCode).toBe(1);
  });

  it("prints what_to_do and withheld_reason each once when both are present", () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    const body = { error: "seat_credential_required", what_to_do: "Use the canonical daemon URL.", withheld_reason: "cross-origin-redirect" };
    const sentence = "The credential was not sent after a redirect to a different origin.";
    expect(refusal.refusalHintLine(body)).toBe("what to do: Use the canonical daemon URL.");
    expect(refusal.refusalHintLines(body)).toEqual(["what to do: Use the canonical daemon URL.", sentence]);
    process.exitCode = 0;
    expect(refusal.printJsonRefusal(body)).toBe(true);
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toEqual({
      ok: false,
      error: "seat_credential_required",
      what_to_do: "Use the canonical daemon URL.",
      withheld_reason: "cross-origin-redirect",
    });
    expect(stderr).toHaveBeenCalledTimes(2);
    expect(stderr).toHaveBeenNthCalledWith(1, "what to do: Use the canonical daemon URL.");
    expect(stderr).toHaveBeenNthCalledWith(2, sentence);
    expect(process.exitCode).toBe(1);
  });

  it.each([
    {
      label: "what_failed and error",
      body: { error: "outside_tailnet", message: "fallback msg", what_failed: "request came from outside the tailnet", what_to_do: "Join the tailnet." },
      expected: "Daemon refused the request (HTTP 302, outside_tailnet): request came from outside the tailnet",
    },
    {
      label: "message and error when what_failed is absent",
      body: { error: "outside_tailnet", message: "peer trust denied", what_to_do: "Join the tailnet." },
      expected: "Daemon refused the request (HTTP 302, outside_tailnet): peer trust denied",
    },
    {
      label: "error only",
      body: { error: "ob79_refusal", what_to_do: "Join the tailnet." },
      expected: "Daemon refused the request (HTTP 302): ob79_refusal",
    },
    {
      label: "what_failed only",
      body: { what_failed: "peer rejected", what_to_do: "Join the tailnet." },
      expected: "Daemon refused the request (HTTP 302): peer rejected",
    },
    {
      label: "what_to_do only",
      body: { what_to_do: "Join the tailnet." },
      expected: "Daemon refused the request (HTTP 302).",
    },
  ])("formats human guided redirect stderr with $label", ({ body, expected }) => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    process.exitCode = 0;
    expect(refusal.reportGuidedRedirect({ status: 302, data: body }, false)).toBe(true);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenNthCalledWith(1, expected);
    expect(stderr).toHaveBeenNthCalledWith(2, "what to do: Join the tailnet.");
    expect(process.exitCode).toBe(1);
  });

  it.each([200, 201, 403, 500])("reportGuidedRedirect ignores non-3xx status %s", (status) => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    process.exitCode = 0;
    expect(refusal.reportGuidedRedirect({ status, data: { error: "outside_tailnet", what_failed: "blocked", what_to_do: "Join." } }, false)).toBe(false);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });
});

describe("workspaces-g2ss.1 shared daemon response classifier", () => {
  const guided = {
    error: "outside_tailnet",
    what_failed: "peer trust failed",
    what_to_do: "Connect to the trusted tailnet.",
  };

  it("classifies 2xx, unguided 3xx, guided 3xx, 4xx, and 5xx consistently", () => {
    expect(refusal.classifyDaemonResponse({ status: 200, data: { ok: true } })).toEqual({ kind: "ok", status: 200 });
    expect(refusal.classifyDaemonResponse({ status: 201, data: guided })).toEqual({ kind: "ok", status: 201 });
    expect(refusal.classifyDaemonResponse({ status: 302, data: { location: "/next" } })).toEqual({ kind: "ok", status: 302 });
    expect(refusal.classifyDaemonResponse({ status: 302, data: guided })).toEqual({
      kind: "guided_redirect",
      status: 302,
      hint: "what to do: Connect to the trusted tailnet.",
    });
    expect(refusal.classifyDaemonResponse({ status: 307, data: JSON.stringify(guided) })).toEqual({
      kind: "guided_redirect",
      status: 307,
      hint: "what to do: Connect to the trusted tailnet.",
    });
    expect(refusal.classifyDaemonResponse({ status: 403, data: guided })).toEqual({
      kind: "client_error",
      status: 403,
      hint: "what to do: Connect to the trusted tailnet.",
    });
    expect(refusal.classifyDaemonResponse({ status: 404, data: { error: "not_found" } })).toEqual({
      kind: "client_error",
      status: 404,
      hint: null,
    });
    expect(refusal.classifyDaemonResponse({ status: 500, data: { error: "boom" } })).toEqual({
      kind: "server_error",
      status: 500,
      hint: null,
    });
    expect(refusal.classifyDaemonResponse({ status: 503, data: null })).toEqual({
      kind: "server_error",
      status: 503,
      hint: null,
    });
  });

  it("exposes consistent predicates and exit codes across all response classes", () => {
    const okRes = { status: 200, data: { ok: true } };
    const guidedRes = { status: 302, data: guided };
    const guidedTextRes = { status: 302, data: JSON.stringify(guided) };
    const clientErr = { status: 400, data: { error: "bad_request" } };
    const serverErr = { status: 502, data: { error: "bad_gateway" } };

    expect(refusal.isDaemonResponseOk(okRes)).toBe(true);
    expect(refusal.isDaemonResponseError(okRes)).toBe(false);
    expect(refusal.isGuidedRedirect(okRes)).toBe(false);
    expect(refusal.isDaemonServerError(okRes)).toBe(false);
    expect(refusal.daemonResponseExitCode(okRes)).toBe(0);

    for (const r of [guidedRes, guidedTextRes]) {
      expect(refusal.isGuidedRedirect(r)).toBe(true);
      expect(refusal.isDaemonResponseError(r)).toBe(true);
      expect(refusal.isDaemonResponseOk(r)).toBe(false);
      expect(refusal.isDaemonServerError(r)).toBe(false);
      expect(refusal.daemonResponseExitCode(r)).toBe(1);
    }

    expect(refusal.isDaemonResponseError(clientErr)).toBe(true);
    expect(refusal.isDaemonServerError(clientErr)).toBe(false);
    expect(refusal.daemonResponseExitCode(clientErr)).toBe(1);

    expect(refusal.isDaemonResponseError(serverErr)).toBe(true);
    expect(refusal.isDaemonServerError(serverErr)).toBe(true);
    expect(refusal.daemonResponseExitCode(serverErr)).toBe(2);

    expect(refusal.isNonSuccessStatus(200)).toBe(false);
    expect(refusal.isNonSuccessStatus(302)).toBe(true);
    expect(refusal.isNonSuccessStatus(403)).toBe(true);
  });

  it("reports guided redirect refusals from JSON-string bodies returned by getText", () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    process.exitCode = 0;
    expect(refusal.reportGuidedRedirect({ status: 302, data: JSON.stringify(guided) }, false)).toBe(true);
    expect(process.exitCode).toBe(1);
    const out = stderr.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(out).toContain("outside_tailnet");
    expect(out).toContain("peer trust failed");
    expect(out).toContain("what to do: Connect to the trusted tailnet.");
  });
});
