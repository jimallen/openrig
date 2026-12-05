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
    const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(render({ error: "unauthorized", what_to_do: "Use the tailnet" })).toBe(true);
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toEqual({ ok: false, error: "unauthorized", what_to_do: "Use the tailnet" });
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr).toHaveBeenCalledWith("what to do: Use the tailnet");
    expect(process.exitCode).toBe(1);
  });

  it("preserves partial-result fields while keeping refusal fields authoritative", () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const body = { error: "blocked", what_to_do: "Retry later" };
    const partial = { ok: true, error: "old", what_to_do: "old", nodes: ["one"] };
    expect(render(body, partial)).toBe(true);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toEqual({ ok: false, error: "blocked", what_to_do: "Retry later", nodes: ["one"] });
    expect(body).toEqual({ error: "blocked", what_to_do: "Retry later" });
    expect(partial.ok).toBe(true);
  });

  it("keeps daemon details and uses a refusal code when none was supplied", () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(render({ what_to_do: "Retry", why_it_matters: "not connected" })).toBe(true);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toEqual({ ok: false, error: "daemon_refusal", what_to_do: "Retry", why_it_matters: "not connected" });
  });

  it.each([null, {}, { error: "ordinary" }, { what_to_do: "  " }])("leaves unguided responses alone: %j", (body) => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    process.exitCode = 0;
    expect(render(body)).toBe(false);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });
});
