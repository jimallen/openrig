// workspaces-pkrl: rig start candidate preview (POST /api/rigs/:id/up { plan: true })
// guided refusal behavior (Jim 2026-12-07: skip that rig only, print error + what-to-do hint,
// emit ob79 --json refusal document preserving restoredRigs + previewErrors, restore other rigs,
// and exit non-zero so the refusal is never missed).

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { Command } from "commander";
import { startCommand } from "../src/commands/start.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";

type UpRouteAnswer = { status: number; body: Record<string, unknown> };

interface CapturedRun {
  stdout: string[];
  stderr: string[];
  exitCode: number | undefined;
}

function runningLifecycleDeps(port: number): LifecycleDeps {
  return {
    fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
    spawn: vi.fn(() => {
      throw new Error("unexpected daemon spawn in running-daemon test");
    }),
    fetch: vi.fn(() => Promise.resolve({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) =>
      p === STATE_FILE
        ? JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-12-07T00:00:00Z" })
        : null,
    ),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn((p: string) => p === STATE_FILE),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
}

async function captureRun(fn: () => Promise<void>): Promise<CapturedRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExitCode = process.exitCode;
  process.exitCode = undefined;
  console.log = (...args: unknown[]) => {
    stdout.push(args.map((a) => String(a)).join(" "));
  };
  console.error = (...args: unknown[]) => {
    stderr.push(args.map((a) => String(a)).join(" "));
  };
  try {
    await fn();
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  const exitCode = process.exitCode;
  process.exitCode = origExitCode;
  return { stdout, stderr, exitCode };
}

function planBody(rigId: string, rigName: string): Record<string, unknown> {
  return {
    status: "plan",
    mode: "restore",
    rigId,
    rigName,
    snapshot: { id: "snap-1", kind: "auto-pre-down", createdAt: "2026-12-07T00:00:00Z" },
    wouldCaptureCurrentState: false,
    nodes: [{ logicalId: "w", intendedAction: "resume-original" }],
    mutated: false,
  };
}

function restoredBody(): Record<string, unknown> {
  return {
    status: "restored",
    rigResult: "fully_restored",
    nodes: [{ logicalId: "w", status: "resumed" }],
    warnings: [],
  };
}

function parseSingleJsonLine(stdout: string[]): Record<string, unknown> {
  const jsonLines = stdout.filter((line) => line.trim().startsWith("{"));
  expect(jsonLines, `expected exactly one JSON line on stdout, got: ${JSON.stringify(stdout)}`).toHaveLength(1);
  const parsed: unknown = JSON.parse(jsonLines[0] ?? "");
  expect(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)).toBe(true);
  return Object.fromEntries(Object.entries(parsed ?? {}));
}

describe("workspaces-pkrl: rig start preview guided refusal skips only that rig", () => {
  let server: http.Server;
  let port: number;
  let summaryRigs: Array<{ id: string; name: string; nodeCount: number; lifecycleState: string }> = [];
  let upRequests: Array<{ rigId: string; plan: unknown }> = [];
  let handleUp: (rigId: string, plan: unknown) => UpRouteAnswer = () => ({ status: 200, body: restoredBody() });

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => {
        raw += chunk.toString("utf8");
      });
      req.on("end", () => {
        const parsedBody: unknown = raw ? JSON.parse(raw) : {};
        const body = typeof parsedBody === "object" && parsedBody !== null && !Array.isArray(parsedBody)
          ? Object.fromEntries(Object.entries(parsedBody))
          : {};
        const url = req.url ?? "";
        const method = req.method ?? "GET";

        if (method === "GET" && url === "/healthz") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (method === "GET" && url === "/api/kernel/status") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ kernel_state: "ready" }));
          return;
        }
        if (method === "GET" && (url === "/api/rigs/summary" || url === "/api/rigs/summary?includeArchived=true")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(summaryRigs));
          return;
        }
        if (method === "GET" && /^\/api\/rigs\/[^/]+$/.test(url)) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ sessions: [] }));
          return;
        }
        const rigUp = method === "POST" ? /^\/api\/rigs\/([^/]+)\/up$/.exec(url) : null;
        if (rigUp?.[1]) {
          const rigId = decodeURIComponent(rigUp[1]);
          upRequests.push({ rigId, plan: body["plan"] });
          const answer = handleUp(rigId, body["plan"]);
          res.writeHead(answer.status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(answer.body));
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected TCP address");
    port = addr.port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  beforeEach(() => {
    vi.stubEnv("OPENRIG_PORT", "0");
    summaryRigs = [
      { id: "rig-refused", name: "refused-rig", nodeCount: 1, lifecycleState: "detached" },
      { id: "rig-ok", name: "ok-rig", nodeCount: 1, lifecycleState: "detached" },
    ];
    upRequests = [];
    handleUp = () => ({ status: 200, body: restoredBody() });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function makeProgram(promptYesNo?: (q: string) => Promise<boolean>): Command {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(startCommand({
      lifecycleDeps: runningLifecycleDeps(port),
      clientFactory: (url: string) => new DaemonClient(url, { redirectPolicy: null }),
      promptYesNo,
    }));
    return prog;
  }

  it("human mode: two rigs where one preview returns HTTP 403 guided refusal skips only that rig, prints error + hint, restores the other, and exits 1", async () => {
    handleUp = (rigId, plan) => {
      if (rigId === "rig-refused") {
        return {
          status: 403,
          body: {
            error: "outside_tailnet",
            code: "outside_tailnet",
            what_to_do: "Connect to the trusted tailnet first.",
          },
        };
      }
      return plan === true
        ? { status: 200, body: planBody("rig-ok", "ok-rig") }
        : { status: 200, body: restoredBody() };
    };

    const run = await captureRun(async () => {
      await makeProgram().parseAsync(["node", "rig", "start", "--all"]);
    });

    expect(upRequests.some((r) => r.rigId === "rig-refused" && r.plan === false)).toBe(false);
    expect(upRequests.some((r) => r.rigId === "rig-ok" && r.plan === false)).toBe(true);
    expect(run.stderr.join("\n")).toContain("refused-rig");
    expect(run.stderr.join("\n")).toContain("outside_tailnet");
    expect(run.stderr.join("\n")).toContain("what to do: Connect to the trusted tailnet first.");
    expect(run.stdout.join("\n")).toContain("ok-rig: fully_restored");
    expect(run.exitCode).toBe(1);
  });

  it("--json mode: two rigs where one preview returns HTTP 403 guided refusal emits ob79 refusal document, restores the other rig, skips the refused rig, and exits 1", async () => {
    handleUp = (rigId, plan) => {
      if (rigId === "rig-refused") {
        return {
          status: 403,
          body: {
            status: "refused",
            error: "outside_tailnet",
            code: "outside_tailnet",
            what_to_do: "Connect to the trusted tailnet first.",
          },
        };
      }
      return plan === true
        ? { status: 200, body: planBody("rig-ok", "ok-rig") }
        : { status: 200, body: restoredBody() };
    };

    const run = await captureRun(async () => {
      await makeProgram().parseAsync(["node", "rig", "start", "--all", "--json"]);
    });

    expect(upRequests.some((r) => r.rigId === "rig-refused" && r.plan === false)).toBe(false);
    expect(upRequests.some((r) => r.rigId === "rig-ok" && r.plan === false)).toBe(true);
    const doc = parseSingleJsonLine(run.stdout);
    expect(doc).toMatchObject({
      ok: false,
      error: "outside_tailnet",
      what_to_do: "Connect to the trusted tailnet first.",
      status: "started_with_errors",
      restoredRigs: [expect.objectContaining({ rigName: "ok-rig", status: "fully_restored" })],
      previewErrors: [
        expect.objectContaining({
          rigId: "rig-refused",
          rigName: "refused-rig",
          code: "outside_tailnet",
          message: "outside_tailnet",
          what_to_do: "Connect to the trusted tailnet first.",
        }),
      ],
    });
    expect(Array.isArray(doc["restoredRigs"]) && doc["restoredRigs"].length).toBe(1);
    expect(run.stderr.join("\n")).toContain("what to do: Connect to the trusted tailnet first.");
    expect(run.exitCode).toBe(1);
  });

  it.each([false, true])("guided HTTP 404 preview refusal is NOT swallowed as no_snapshot (json=%s)", async (json) => {
    handleUp = (rigId, plan) => {
      if (rigId === "rig-refused") {
        return {
          status: 404,
          body: {
            error: "peer_route_refused",
            code: "peer_route_refused",
            what_to_do: "Point OPENRIG_URL at the owning daemon.",
          },
        };
      }
      return plan === true
        ? { status: 200, body: planBody("rig-ok", "ok-rig") }
        : { status: 200, body: restoredBody() };
    };

    const run = await captureRun(async () => {
      await makeProgram().parseAsync(["node", "rig", "start", "--all", ...(json ? ["--json"] : [])]);
    });

    expect(upRequests.some((r) => r.rigId === "rig-refused" && r.plan === false)).toBe(false);
    expect(upRequests.some((r) => r.rigId === "rig-ok" && r.plan === false)).toBe(true);
    expect(run.stderr.join("\n")).toContain("what to do: Point OPENRIG_URL at the owning daemon.");
    expect(run.exitCode).toBe(1);
    if (json) {
      const doc = parseSingleJsonLine(run.stdout);
      expect(doc).toMatchObject({
        ok: false,
        error: "peer_route_refused",
        what_to_do: "Point OPENRIG_URL at the owning daemon.",
        status: "started_with_errors",
        previewErrors: [expect.objectContaining({ rigName: "refused-rig", what_to_do: "Point OPENRIG_URL at the owning daemon." })],
      });
    }
  });

  it("control: unguided HTTP 404 (no_snapshot, no what_to_do) remains a clean exclusion", async () => {
    handleUp = (rigId, plan) => {
      if (rigId === "rig-refused") {
        return { status: 404, body: { error: "no_snapshot" } };
      }
      return plan === true
        ? { status: 200, body: planBody("rig-ok", "ok-rig") }
        : { status: 200, body: restoredBody() };
    };

    const run = await captureRun(async () => {
      await makeProgram().parseAsync(["node", "rig", "start", "--all", "--json"]);
    });

    expect(upRequests.some((r) => r.rigId === "rig-refused" && r.plan === false)).toBe(false);
    expect(upRequests.some((r) => r.rigId === "rig-ok" && r.plan === false)).toBe(true);
    const doc = parseSingleJsonLine(run.stdout);
    expect(doc["status"]).toBe("started");
    expect(doc["ok"]).toBeUndefined();
    expect(doc["previewErrors"]).toBeUndefined();
    expect(run.exitCode).toBeUndefined();
  });

  it.each([false, true])("guided HTTP 307 redirect preview refusal skips only that rig and prints cross-origin credential notice (json=%s)", async (json) => {
    handleUp = (rigId, plan) => {
      if (rigId === "rig-refused") {
        return {
          status: 307,
          body: {
            error: "redirect_refused",
            what_to_do: "Use the peer daemon URL directly.",
            withheld_reason: "cross-origin-redirect",
          },
        };
      }
      return plan === true
        ? { status: 200, body: planBody("rig-ok", "ok-rig") }
        : { status: 200, body: restoredBody() };
    };

    const run = await captureRun(async () => {
      await makeProgram().parseAsync(["node", "rig", "start", "--all", ...(json ? ["--json"] : [])]);
    });

    expect(upRequests.some((r) => r.rigId === "rig-refused" && r.plan === false)).toBe(false);
    expect(upRequests.some((r) => r.rigId === "rig-ok" && r.plan === false)).toBe(true);
    expect(run.stderr.join("\n")).toContain("what to do: Use the peer daemon URL directly.");
    expect(run.stderr.join("\n")).toContain("The credential was not sent after a redirect to a different origin.");
    expect(run.exitCode).toBe(1);
    if (json) {
      const doc = parseSingleJsonLine(run.stdout);
      expect(doc).toMatchObject({
        ok: false,
        error: "redirect_refused",
        what_to_do: "Use the peer daemon URL directly.",
        status: "started_with_errors",
      });
    }
  });

  it.each([false, true])("guided HTTP 200 preview refusal (even with status='plan' fields) is refused, never restored (json=%s)", async (json) => {
    handleUp = (rigId, plan) => {
      if (rigId === "rig-refused") {
        return {
          status: 200,
          body: {
            ...planBody("rig-refused", "refused-rig"),
            error: "guided_2xx_refusal",
            what_to_do: "Authenticate with the peer daemon first.",
          },
        };
      }
      return plan === true
        ? { status: 200, body: planBody("rig-ok", "ok-rig") }
        : { status: 200, body: restoredBody() };
    };

    const run = await captureRun(async () => {
      await makeProgram().parseAsync(["node", "rig", "start", "--all", ...(json ? ["--json"] : [])]);
    });

    expect(upRequests.some((r) => r.rigId === "rig-refused" && r.plan === false)).toBe(false);
    expect(upRequests.some((r) => r.rigId === "rig-ok" && r.plan === false)).toBe(true);
    expect(run.stderr.join("\n")).toContain("what to do: Authenticate with the peer daemon first.");
    expect(run.exitCode).toBe(1);
    if (json) {
      const doc = parseSingleJsonLine(run.stdout);
      expect(doc).toMatchObject({
        ok: false,
        error: "guided_2xx_refusal",
        what_to_do: "Authenticate with the peer daemon first.",
        status: "started_with_errors",
      });
    }
  });

  it("single refused rig (zero candidates) under --json emits ob79 refusal document + previewErrors + exit 1", async () => {
    summaryRigs = [{ id: "rig-refused", name: "refused-rig", nodeCount: 1, lifecycleState: "detached" }];
    handleUp = () => ({
      status: 403,
      body: {
        error: "outside_tailnet",
        code: "outside_tailnet",
        what_to_do: "Connect to the trusted tailnet first.",
      },
    });

    const run = await captureRun(async () => {
      await makeProgram().parseAsync(["node", "rig", "start", "--all", "--json"]);
    });

    expect(upRequests.some((r) => r.plan === false)).toBe(false);
    const doc = parseSingleJsonLine(run.stdout);
    expect(doc).toMatchObject({
      ok: false,
      error: "outside_tailnet",
      what_to_do: "Connect to the trusted tailnet first.",
      status: "started_with_errors",
      candidates: [],
      restoredRigs: [],
      previewErrors: [expect.objectContaining({ rigName: "refused-rig", what_to_do: "Connect to the trusted tailnet first." })],
    });
    expect(run.stderr.join("\n")).toContain("what to do: Connect to the trusted tailnet first.");
    expect(run.exitCode).toBe(1);
  });

  it("control: unguided HTTP 500 preview error under --json keeps non-refusal shape without ok:false", async () => {
    handleUp = (rigId, plan) => {
      if (rigId === "rig-refused") {
        return { status: 500, body: { error: "internal server error", code: "restore_error" } };
      }
      return plan === true
        ? { status: 200, body: planBody("rig-ok", "ok-rig") }
        : { status: 200, body: restoredBody() };
    };

    const run = await captureRun(async () => {
      await makeProgram().parseAsync(["node", "rig", "start", "--all", "--json"]);
    });

    const doc = parseSingleJsonLine(run.stdout);
    expect(doc["status"]).toBe("started_with_errors");
    expect(doc["ok"]).toBeUndefined();
    expect(doc["what_to_do"]).toBeUndefined();
    expect(run.exitCode).toBe(1);
  });

  it("--json mode: two refused rigs plus one ok rig prints every refusal hint, restores ok rig, skips both refused rigs, and emits ob79 refusal document", async () => {
    summaryRigs = [
      { id: "rig-refused-1", name: "refused-one", nodeCount: 1, lifecycleState: "detached" },
      { id: "rig-refused-2", name: "refused-two", nodeCount: 1, lifecycleState: "detached" },
      { id: "rig-ok", name: "ok-rig", nodeCount: 1, lifecycleState: "detached" },
    ];
    handleUp = (rigId, plan) => {
      if (rigId === "rig-refused-1") {
        return { status: 403, body: { error: "outside_tailnet", code: "outside_tailnet", what_to_do: "Hint one." } };
      }
      if (rigId === "rig-refused-2") {
        return { status: 403, body: { error: "token_missing", code: "token_missing", what_to_do: "Hint two." } };
      }
      return plan === true
        ? { status: 200, body: planBody("rig-ok", "ok-rig") }
        : { status: 200, body: restoredBody() };
    };

    const run = await captureRun(async () => {
      await makeProgram().parseAsync(["node", "rig", "start", "--all", "--json"]);
    });

    expect(upRequests.some((r) => r.rigId === "rig-refused-1" && r.plan === false)).toBe(false);
    expect(upRequests.some((r) => r.rigId === "rig-refused-2" && r.plan === false)).toBe(false);
    expect(upRequests.some((r) => r.rigId === "rig-ok" && r.plan === false)).toBe(true);
    const doc = parseSingleJsonLine(run.stdout);
    expect(doc).toMatchObject({
      ok: false,
      error: "outside_tailnet",
      what_to_do: "Hint one.",
      status: "started_with_errors",
      restoredRigs: [expect.objectContaining({ rigName: "ok-rig", status: "fully_restored" })],
      previewErrors: [
        expect.objectContaining({ rigName: "refused-one", what_to_do: "Hint one." }),
        expect.objectContaining({ rigName: "refused-two", what_to_do: "Hint two." }),
      ],
    });
    expect(run.stderr.join("\n")).toContain("what to do: Hint one.");
    expect(run.stderr.join("\n")).toContain("what to do: Hint two.");
    expect(run.exitCode).toBe(1);
  });

  it("--rigs naming only the refused rig under --json emits ob79 refusal document + previewErrors + exit 1", async () => {
    handleUp = (rigId, plan) => {
      if (rigId === "rig-refused") {
        return { status: 403, body: { error: "outside_tailnet", code: "outside_tailnet", what_to_do: "Join the tailnet." } };
      }
      return plan === true
        ? { status: 200, body: planBody("rig-ok", "ok-rig") }
        : { status: 200, body: restoredBody() };
    };

    const run = await captureRun(async () => {
      await makeProgram().parseAsync(["node", "rig", "start", "--rigs", "refused-rig", "--json"]);
    });

    expect(upRequests.some((r) => r.plan === false)).toBe(false);
    const doc = parseSingleJsonLine(run.stdout);
    expect(doc).toMatchObject({
      ok: false,
      error: "outside_tailnet",
      what_to_do: "Join the tailnet.",
      status: "started_with_errors",
      previewErrors: [expect.objectContaining({ rigName: "refused-rig", what_to_do: "Join the tailnet." })],
    });
    expect(run.stderr.join("\n")).toContain("what to do: Join the tailnet.");
    expect(run.exitCode).toBe(1);
  });

  it("non-TTY without headless flags under --json still emits ob79 refusal document + previewErrors + exit 1", async () => {
    handleUp = (rigId, plan) => {
      if (rigId === "rig-refused") {
        return { status: 403, body: { error: "outside_tailnet", code: "outside_tailnet", what_to_do: "Join the tailnet." } };
      }
      return plan === true
        ? { status: 200, body: planBody("rig-ok", "ok-rig") }
        : { status: 200, body: restoredBody() };
    };

    const run = await captureRun(async () => {
      await makeProgram().parseAsync(["node", "rig", "start", "--json"]);
    });

    const doc = parseSingleJsonLine(run.stdout);
    expect(doc).toMatchObject({
      ok: false,
      error: "outside_tailnet",
      what_to_do: "Join the tailnet.",
      status: "started_with_errors",
      previewErrors: [expect.objectContaining({ rigName: "refused-rig", what_to_do: "Join the tailnet." })],
    });
    expect(run.stderr.join("\n")).toContain("what to do: Join the tailnet.");
    expect(run.exitCode).toBe(1);
  });

  it("B1 control: --rigs <missing> --json with NO preview refusals keeps base behavior (empty stdout, stderr listing missing + available candidates, exit 1)", async () => {
    summaryRigs = [
      { id: "rig-ok", name: "ok-rig", nodeCount: 1, lifecycleState: "detached" },
    ];
    handleUp = (_rigId, plan) => (
      plan === true
        ? { status: 200, body: planBody("rig-ok", "ok-rig") }
        : { status: 200, body: restoredBody() }
    );

    const run = await captureRun(async () => {
      await makeProgram().parseAsync(["node", "rig", "start", "--rigs", "ghost-rig", "--json"]);
    });

    expect(upRequests.some((r) => r.plan === false)).toBe(false);
    expect(run.stdout).toEqual([]);
    expect(run.stderr.join("\n")).toContain("Rig(s) not found in candidate set: ghost-rig");
    expect(run.stderr.join("\n")).toContain("Available candidates: ok-rig");
    expect(run.exitCode).toBe(1);
  });

  it.each([false, true])("B2: guided HTTP 503 preview refusal skips only that rig, prints error + hint, restores ok rig, emits ob79 --json refusal document, and exits 1 (json=%s)", async (json) => {
    handleUp = (rigId, plan) => {
      if (rigId === "rig-refused") {
        return {
          status: 503,
          body: {
            error: "service_unavailable",
            code: "maintenance_window",
            what_to_do: "Retry after maintenance window.",
          },
        };
      }
      return plan === true
        ? { status: 200, body: planBody("rig-ok", "ok-rig") }
        : { status: 200, body: restoredBody() };
    };

    const run = await captureRun(async () => {
      await makeProgram().parseAsync(["node", "rig", "start", "--all", ...(json ? ["--json"] : [])]);
    });

    expect(upRequests.some((r) => r.rigId === "rig-refused" && r.plan === false)).toBe(false);
    expect(upRequests.some((r) => r.rigId === "rig-ok" && r.plan === false)).toBe(true);
    expect(run.stderr.join("\n")).toContain("what to do: Retry after maintenance window.");
    expect(run.exitCode).toBe(1);
    if (json) {
      const doc = parseSingleJsonLine(run.stdout);
      expect(doc).toMatchObject({
        ok: false,
        error: "service_unavailable",
        what_to_do: "Retry after maintenance window.",
        status: "started_with_errors",
        restoredRigs: [expect.objectContaining({ rigName: "ok-rig", status: "fully_restored" })],
        previewErrors: [
          expect.objectContaining({
            rigId: "rig-refused",
            rigName: "refused-rig",
            code: "maintenance_window",
            message: "service_unavailable",
            what_to_do: "Retry after maintenance window.",
          }),
        ],
      });
    } else {
      expect(run.stderr.join("\n")).toContain("service_unavailable");
      expect(run.stdout.join("\n")).toContain("ok-rig: fully_restored");
    }
  });
});
