import { afterEach, describe, expect, it, vi } from "vitest";
import { daemonStatusGuard } from "../src/daemon-lifecycle.js";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";

const originalExitCode = process.exitCode;

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = originalExitCode;
});

const HUMAN_GUARD_COMMANDS: { label: string; args: string[] }[] = [
  { label: "ps", args: ["ps"] },
  { label: "queue list", args: ["queue", "list"] },
  { label: "seat status", args: ["seat", "status", "dev@ob79"] },
  { label: "archive", args: ["archive", "ob79"] },
  { label: "usage top", args: ["usage", "top"] },
  { label: "snapshot list (human-only guard)", args: ["snapshot", "list", "ob79"] },
];

describe("workspaces-0c8n: daemonStatusGuard prints guided /healthz refusals in human mode", () => {
  it.each(HUMAN_GUARD_COMMANDS)(
    "$label in human mode prints the guided /healthz error and what-to-do hint on stderr with exit 1",
    async ({ args }) => {
      const daemon = await guidedRefusalDaemon({
        responses: { "GET /healthz": { status: 403, body: GUIDED_REFUSAL } },
      });
      try {
        const port = new URL(daemon.url).port;
        const result = await daemon.run(args, undefined, { json: false });
        expect(daemon.requests).toEqual(["GET /healthz"]);
        expect(result.exit).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain(`port ${port}`);
        expect(result.stderr).toContain(`healthz refused: ${GUIDED_REFUSAL.error}`);
        expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
        expect(result.stderr).not.toContain("Daemon did not respond");
      } finally {
        await daemon.close();
      }
    },
    20_000,
  );

  it("human mode also prints a guided HTTP 200 /healthz refusal on stderr with exit 1", async () => {
    const daemon = await guidedRefusalDaemon({
      responses: { "GET /healthz": { status: 200, body: { ok: true, ...GUIDED_REFUSAL } } },
    });
    try {
      const result = await daemon.run(["ps"], undefined, { json: false });
      expect(daemon.requests).toEqual(["GET /healthz"]);
      expect(result.exit).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(`healthz refused: ${GUIDED_REFUSAL.error}`);
      expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
      expect(result.stderr).not.toContain("Daemon did not respond");
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it("keeps --json guided /healthz refusal output unchanged and keeps unguided human /healthz 503 generic", async () => {
    const guidedDaemon = await guidedRefusalDaemon({
      responses: { "GET /healthz": { status: 403, body: GUIDED_REFUSAL } },
    });
    try {
      const jsonResult = await guidedDaemon.run(["ps"]);
      expect(guidedDaemon.requests).toEqual(["GET /healthz"]);
      expect(jsonResult.exit).toBe(1);
      expect(JSON.parse(jsonResult.stdout)).toEqual({ ok: false, ...GUIDED_REFUSAL });
      expect(jsonResult.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    } finally {
      await guidedDaemon.close();
    }

    const unguidedDaemon = await guidedRefusalDaemon({
      responses: { "GET /healthz": { status: 503, body: { error: "overloaded" } } },
    });
    try {
      const humanResult = await unguidedDaemon.run(["ps"], undefined, { json: false });
      expect(unguidedDaemon.requests).toEqual(["GET /healthz"]);
      expect(humanResult.exit).toBe(1);
      expect(humanResult.stdout).toBe("");
      expect(humanResult.stderr).toContain("Daemon did not respond");
      expect(humanResult.stderr).not.toContain("what to do:");
    } finally {
      await unguidedDaemon.close();
    }
  }, 20_000);

  it("daemonStatusGuard human formatting matches omdx with port/pid, handles omitted port, detail, fallback error, and siblingHint", () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });

    // With port + pid (matches rig daemon status / omdx)
    process.exitCode = 0;
    expect(daemonStatusGuard({
      state: "running",
      healthy: false,
      port: 7433,
      pid: 4242,
      healthRefusal: { error: "outside_tailnet", what_to_do: "Connect to the tailnet." },
    })).toBe(false);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr.mock.calls.map((c) => String(c[0]))).toEqual([
      "Daemon running on port 7433 (pid 4242) — healthz refused: outside_tailnet",
      "what to do: Connect to the tailnet.",
    ]);
    expect(process.exitCode).toBe(1);

    // Without port + with what_failed + siblingHint
    stderr.mockClear();
    process.exitCode = 0;
    expect(daemonStatusGuard({
      state: "running",
      healthy: false,
      healthRefusal: { error: "outside_tailnet", what_failed: "Peer outside tailnet", what_to_do: "Connect." },
      siblingHint: { resolvedHome: "/a/.openrig", siblingHome: "/a/.openrig-vm" },
    })).toBe(false);
    const lines = stderr.mock.calls.map((c) => String(c[0]));
    expect(lines[0]).toBe("Daemon healthz refused: outside_tailnet: Peer outside tailnet");
    expect(lines[0]).not.toContain("undefined");
    expect(lines[1]).toBe("what to do: Connect.");
    expect(lines[2]).toContain("/a/.openrig-vm");
    expect(process.exitCode).toBe(1);

    // Missing error field falls back to daemon_refusal
    stderr.mockClear();
    process.exitCode = 0;
    expect(daemonStatusGuard({
      state: "running",
      healthy: false,
      healthRefusal: { what_to_do: "Check credentials." },
    })).toBe(false);
    expect(stderr.mock.calls.map((c) => String(c[0]))).toEqual([
      "Daemon healthz refused: daemon_refusal",
      "what to do: Check credentials.",
    ]);
    expect(process.exitCode).toBe(1);
  });
});
