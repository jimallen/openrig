// workspaces-oi4t.21.3 (E2-C): where a served or optional value can be absent, the CLI says so in words
// ("unknown", "?", "none", or omitting the clause) rather than printing JavaScript's "null" or "undefined".
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { DaemonClient } from "../src/client.js";
import { getDaemonUrl, STATE_FILE, type DaemonStatus, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { stubChildProcess } from "./helpers/stub-child-process.js";
import { describeBindingConflict } from "../src/host-bindings.js";
import { resolveRemoteRigId } from "../src/remote-host-ops.js";
import { bundleIdentityLines } from "../src/lib/bundle-source.js";
import { formatSeatPlacement } from "../src/lib/seat-placement-listing.js";
import { renderGcReport } from "../src/worktree-gc.js";
import { renderSweepReport } from "../src/worktree-sweep.js";
import { costLine } from "../src/commands/usage.js";
import { renderToLine } from "../src/commands/send.js";
import { bundleRoutingSummary } from "../src/commands/bundle.js";
import { renderInstanceShow } from "../src/commands/workflow-render.js";
import { providerCommand } from "../src/commands/provider.js";
import { seatCommand } from "../src/commands/seat.js";
import { broadcastCommand } from "../src/commands/broadcast.js";

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

async function runCliCommand(cmd: Command, args: string[]): Promise<{ stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
    out.push(parts.map((p) => String(p)).join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
    err.push(parts.map((p) => String(p)).join(" "));
  });
  await cmd.parseAsync(args, { from: "user" });
  return { stdout: out.join("\n"), stderr: err.join("\n") };
}

async function withLoopbackJsonServer(
  handler: (req: http.IncomingMessage) => { status: number; body: unknown },
  run: (deps: { lifecycleDeps: LifecycleDeps; clientFactory: (url: string) => DaemonClient }) => Promise<void>,
): Promise<void> {
  const server = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", pid: process.pid }));
      return;
    }
    const { status, body } = handler(req);
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected loopback tcp address");
    const port = addr.port;
    const lifecycleDeps: LifecycleDeps = {
      fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
      spawn: vi.fn(() => stubChildProcess({ pid: 1, unref: vi.fn() })),
      fetch: vi.fn(() => Promise.resolve({ ok: true })),
      kill: vi.fn(() => true),
      readFile: (p: string) => (p === STATE_FILE ? JSON.stringify({ pid: process.pid, port, host: "127.0.0.1", db: "/tmp/db", startedAt: "2026-12-14T00:00:00Z" }) : null),
      writeFile: vi.fn(),
      removeFile: vi.fn(),
      exists: (p: string) => p === STATE_FILE,
      mkdirp: vi.fn(),
      openForAppend: vi.fn(() => 3),
      isProcessAlive: () => true,
    };
    await run({
      lifecycleDeps,
      clientFactory: (url: string) => new DaemonClient(url),
    });
  } finally {
    await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  }
}

describe("workspaces-oi4t.21.3: absent CLI values render as decided words, never null or undefined", () => {
  it("usage costLine: missing Pi/Claude session ids, timestamps, reasons, and OpenRouter counts read 'unknown' or '?'", () => {
    const piReported = costLine({
      seatSession: "dev@rig",
      runtime: "pi",
      status: "reported",
      costUsd: 1.25,
      window: {},
      providerCharge: { status: "reported", costUsd: 0.5, requests: {} },
    });
    expect(piReported).toContain("for Pi session unknown");
    expect(piReported).toContain("OpenRouter charge $0.50 USD for ? of ? requests");
    expect(piReported).not.toMatch(/\bundefined\b|\bnull\b/);

    const piAbsent = costLine({
      seatSession: "dev@rig",
      runtime: "pi",
      status: "absent",
      window: {},
      providerCharge: { status: "pending", requests: {} },
    });
    expect(piAbsent).toContain("cost: not reported (unknown) for Pi session unknown");
    expect(piAbsent).toContain("OpenRouter charge pending for ? requests");
    expect(piAbsent).not.toMatch(/\bundefined\b|\bnull\b/);

    const piUnavailable = costLine({
      seatSession: "dev@rig",
      runtime: "pi",
      status: "absent",
      reason: "none",
      window: {},
      providerCharge: { status: "unavailable" },
    });
    expect(piUnavailable).toContain("OpenRouter charge unavailable (unknown)");

    const claudeReported = costLine({
      seatSession: "dev@rig",
      runtime: "claude-code",
      status: "reported",
      costUsd: 2,
      window: {},
    });
    expect(claudeReported).toContain("for session unknown since unknown, as of unknown");
    expect(claudeReported).not.toMatch(/\bundefined\b|\bnull\b/);

    expect(costLine({ seatSession: "dev@rig", status: "absent" })).toContain("cost: not reported (unknown)");
    expect(costLine({ seatSession: "dev@rig", status: "no-cost-method" })).toContain("cost: unknown");
    expect(costLine({ seatSession: "dev@rig", status: "other" })).toBe("dev@rig  cost: unknown (unknown)");
  });

  it("getDaemonUrl: falls back to DEFAULT_PORT when status.port is omitted", () => {
    const status: DaemonStatus = { state: "running", host: "127.0.0.1" };
    expect(getDaemonUrl(status)).toBe("http://127.0.0.1:7433");
  });

  it("describeBindingConflict: renders missing conflict.hostId as 'unknown'", () => {
    const line = describeBindingConflict("sparky", {
      hostId: "host-learned",
      firstObservedAt: "2026-12-14T00:00:00Z",
      lastObservedAt: "2026-12-14T00:00:00Z",
    });
    expect(line).toContain("observed self-id 'unknown'");
    expect(line).not.toContain("undefined");
  });

  it("resolveRemoteRigId: renders missing host lookup error as non-undefined text", async () => {
    const res = await resolveRemoteRigId("missing-host", "demo", {
      clientFactory: (url: string) => new DaemonClient(url),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [] } }),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).not.toContain("undefined");
    }
  });

  it("bundleIdentityLines & bundleRoutingSummary: absent coverage and projectRegistration fields render 'unknown'", () => {
    const idLines = bundleIdentityLines({ packageDigest: { value: "abc123" } }).join("\n");
    expect(idLines).toContain("Coverage: unknown; packaged files only");
    expect(idLines).not.toContain("undefined");

    const routing = bundleRoutingSummary({
      projectRegistration: { status: "registered", projectFolderKept: true },
    }).join("\n");
    expect(routing).toContain("Project: unknown (registered) at unknown; rig unknown is associated with it in unknown");
    expect(routing).toContain("kept the existing folder at unknown");
    expect(routing).not.toContain("undefined");
  });

  it("formatSeatPlacement: placed seat without space or tab renders 'unknown / unknown'", () => {
    const out = formatSeatPlacement(
      { seats: [{ rigName: "demo", logicalId: "dev.impl", sessionName: "dev-impl@demo", state: "placed" }] },
      true,
    );
    expect(out.lines[0]).toBe("dev-impl@demo  PLACED  unknown / unknown");
    expect(out.lines.join("\n")).not.toContain("undefined");
  });

  it("renderGcReport & renderSweepReport: omit '@ <sha>' when intoSha is absent", () => {
    const gcText = renderGcReport({
      apply: false,
      olderThanMs: 0,
      self: false,
      owner: null,
      repos: [{ repo: "/tmp/repo", mainWorktree: "/tmp/repo", into: "main", intoSha: null, error: null, worktrees: [] }],
    });
    expect(gcText).toContain("(merged = ancestor of, or patch-equivalent on, main)");
    expect(gcText).not.toContain("undefined");

    const sweepText = renderSweepReport({
      apply: false,
      olderThanMs: 0,
      owner: null,
      unreadableProcesses: 0,
      repos: [{ repo: "/tmp/repo", mainWorktree: "/tmp/repo", into: "main", intoSha: null, error: null, worktrees: [] }],
    });
    expect(sweepText).toContain("(merged = ancestor of main)");
    expect(sweepText).not.toContain("undefined");
  });

  it("renderToLine: rig-broadcast with missing rig or seat count renders 'unknown' and '?'", () => {
    expect(renderToLine("dev@rig", { kind: "rig-broadcast" })).toBe("To: broadcast to unknown (? seats)");
  });

  it("workflow-render: absent graphSource.mode and exception obligation fields never print undefined", () => {
    const shown = renderInstanceShow({
      instanceId: "wf-1",
      status: "running",
      lifecycleBinding: { graphSource: {} },
      exceptionObligations: [{ qitemId: "q-1", inspectCommand: "rig queue show q-1" }],
    }).join("\n");
    expect(shown).toContain("boundary: unknown · legacy");
    expect(shown).toContain("exception obligation: q-1 · owner=unknown · state=unknown");
    expect(shown).not.toMatch(/\bundefined\b|\bnull\b/);
  });

  it("provider status: absent wire fields in accounts, hostUsage, usage, and seatAccounts render decided words", async () => {
    await withLoopbackJsonServer(
      () => ({
        status: 200,
        body: {
          accounts: [{}],
          bindings: [
            {
              anomalies: [
                { kind: "same_account_on_n_seats", seats: ["a@r", "b@r"] },
                { kind: "seat_with_no_account" },
              ],
            },
          ],
          signals: [],
          hostUsage: [
            {
              windows: [{}],
              anomalies: [{ kind: "conflicting_seat_windows", seats: ["a@r", "b@r"] }],
            },
          ],
          usage: [
            {
              identity: { source: "unresolved" },
              unresolved: {},
              windows: [{ remainingPercent: null, disagreeingSeats: [{ usedPercent: 25 }] }],
              lastRefresh: { outcome: "failed" },
              savedProfiles: { names: ["p1"] },
            },
          ],
          seatAccounts: [
            { configured: { source: "registry" } },
            { configured: { source: "seat_home", login: { outcome: "ok", loggedIn: true } } },
            { configured: { source: "unknown" } },
          ],
        },
      }),
      async (deps) => {
        const { stdout } = await runCliCommand(providerCommand(deps), ["status"]);
        expect(stdout).toContain("unknown (unknown)  auth=unknown  unmanaged");
        expect(stdout).toContain("same account on ? seats: a@r, b@r");
        expect(stdout).toContain("seat with no bound account: unknown");
        expect(stdout).toContain("unknown  unknown  [unknown ?%]");
        expect(stdout).toContain("conflict (unknown): a@r vs b@r — no evidence");
        expect(stdout).toContain("kept from the ? most recent unresolved reads");
        expect(stdout).toContain("current availability: unknown");
        expect(stdout).toContain("configured: profile unknown (registry, recorded unknown)");
        expect(stdout).toContain("configured: own Claude home · allowance not linked");
        expect(stdout).toContain("login at unknown: logged in");
        expect(stdout).not.toMatch(/\bundefined\b|\bnull\b/);
      },
    );
  });

  it("seat effort & broadcast: missing seat/emitted/observed/sent/total fields render decided words", async () => {
    await withLoopbackJsonServer(
      (req) => {
        if (req.url?.startsWith("/api/seat/effort/")) {
          return {
            status: 200,
            body: {
              runtime: "claude-code",
              requested: null,
              saved: { effective: null, source: "default" },
              emitted: { state: "observed" },
              observed: { state: "observed" },
              precedence: { decided: true, detail: "" },
              summary: "ok",
            },
          };
        }
        return { status: 200, body: { results: [] } };
      },
      async (deps) => {
        const seatOut = await runCliCommand(seatCommand(deps), ["effort", "dev@rig"]);
        expect(seatOut.stdout).toContain("Effort for unknown@unknown (claude-code):");
        expect(seatOut.stdout).toContain("Launch:    no effort flag");
        expect(seatOut.stdout).toContain("Native:    unknown sent with the latest turn, unknown (unknown, unknown)");
        expect(seatOut.stdout).not.toMatch(/\bundefined\b|\bnull\b/);

        const bcastOut = await runCliCommand(
          broadcastCommand(deps),
          ["--rig", "demo", "hello"],
        );
        expect(bcastOut.stdout).toContain("unknown/unknown delivered");
        expect(bcastOut.stdout).not.toMatch(/\bundefined\b|\bnull\b/);
      },
    );
  });
});
