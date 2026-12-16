// OPR.0.3.4.1 — rig start: one-command recovery orchestrator tests.
// Tests verify composition (slice-02 /api/up called, never private restore),
// headless flags, honest reporting, kernel invariant, and idempotency.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { stubChildProcess } from "./helpers/stub-child-process.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import http from "node:http";
import { Command } from "commander";
import { startCommand } from "../src/commands/start.js";
import { DaemonClient, DaemonConnectionError, DaemonTimeoutError } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { printedSeatLaunchCommands, runPrintedSeatCommand } from "./helpers/advised-command.js";
import { HC_TESTED_VERSION } from "../src/tmux-health.js";
import { must } from "./helpers/must.js";


// workspaces-o9o.181: these rows exercise the configured-daemon fallback. The hermetic fixture home is not the default
// home, and a non-default home never falls back to the built-in daemon address, so the port is configured explicitly here.
beforeEach(() => { vi.stubEnv("OPENRIG_PORT", "0"); }); // 0: the real preflight opens no socket (never the default port)
afterEach(() => { vi.unstubAllEnvs(); });

function mockLifecycleDeps(): LifecycleDeps {
  return { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
    spawn: vi.fn(() => stubChildProcess({ pid: 1, unref: vi.fn() })),
    fetch: vi.fn(() => Promise.resolve({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
}

async function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExitCode = process.exitCode;
  process.exitCode = undefined;
  console.log = (...args: unknown[]) => logs.push(args.join(" "));
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  try { await fn(); } finally { console.log = origLog; console.error = origErr; }
  const exitCode = process.exitCode;
  process.exitCode = origExitCode;
  return { logs, exitCode };
}

describe("rig start (OPR.0.3.4.1)", () => {
  let server: http.Server;
  let port: number;
  let upBodies: Record<string, unknown>[] = [];
  let seatPosts: { path: string; body: Record<string, unknown> }[] = [];
  let seatAnswer: { status: number; data: Record<string, unknown> } = { status: 200, data: { ok: true } };
  let summaryRefusal: Record<string, unknown> | null = null;
  let seatAnswerForPath: ((path: string) => { status: number; data: Record<string, unknown> }) | undefined;
  let routes: Record<string, (req: http.IncomingMessage, body: Record<string, unknown>) => unknown>;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => { raw += c.toString("utf8"); });
      req.on("end", () => {
        const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
        const url = req.url ?? "";
        const method = req.method ?? "GET";

        if (method === "GET" && url === "/healthz") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (method === "GET" && url === "/api/kernel/status") {
          const handler = routes["/api/kernel/status"];
          const data = handler ? handler(req, body) : { kernel_state: "ready" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(data));
          return;
        }
        if (method === "GET" && (url === "/api/rigs/summary" || url === "/api/rigs/summary?includeArchived=true")) {
          if (summaryRefusal) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify(summaryRefusal));
            return;
          }
          // OF-152: the archive-aware listing (what advice weighs) may add archived rigs; it is the plain one otherwise.
          const handler = (url.endsWith("?includeArchived=true") ? routes["/api/rigs/summary?includeArchived=true"] : undefined) ?? routes["/api/rigs/summary"];
          const data = handler ? handler(req, body) : [];
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(data));
          return;
        }
        if (method === "GET" && (/^\/api\/rigs\/[^/]+$/.exec(url))) {
          const handler = routes["/api/rigs/:id"];
          const data = handler ? handler(req, body) : { sessions: [] };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(data));
          return;
        }
        if (method === "POST" && url === "/api/up") {
          upBodies.push(body);
          const handler = routes["/api/up"];
          const data = handler ? handler(req, body) : {};
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(data));
          return;
        }
        if (method === "POST" && url.startsWith("/api/seat/launch/")) {
          seatPosts.push({ path: url, body });
          const answer = seatAnswerForPath?.(url) ?? seatAnswer;
          res.writeHead(answer.status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(answer.data));
          return;
        }
        // Id-based plan preview: POST /api/rigs/:id/up (used by rig start candidate discovery)
        const rigUpMatch = method === "POST" && (/^\/api\/rigs\/([^/]+)\/up$/.exec(url));
        if (rigUpMatch) {
          upBodies.push({ ...body, _rigIdRoute: rigUpMatch[1] });
          const handler = routes["/api/rigs/:id/up"] ?? routes["/api/up"];
          const data = handler ? handler(req, { ...body, _rigId: rigUpMatch[1] }) : {};
          const httpStatus = (data as Record<string, unknown> | null | undefined)?.["_httpStatus"] as number | undefined;
          res.writeHead(httpStatus ?? 200, { "Content-Type": "application/json" });
          const cleanData = { ...(data as Record<string, unknown>) };
          delete cleanData["_httpStatus"];
          res.end(JSON.stringify(httpStatus ? cleanData : data));
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((r) => { server.listen(0, "127.0.0.1", r); });
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => { server.close(); });

  beforeEach(() => {
    upBodies = [];
    seatPosts = [];
    seatAnswer = { status: 200, data: { ok: true } };
    summaryRefusal = null;
    seatAnswerForPath = undefined;
    routes = {};
  });

  function deps(promptYesNo?: (q: string) => Promise<boolean>) {
    return {
      lifecycleDeps: {
        ...mockLifecycleDeps(),
        exists: vi.fn((p: string) => p === STATE_FILE),
        readFile: vi.fn((p: string) => p === STATE_FILE
          ? JSON.stringify({ pid: 123, port, db: "t.sqlite", startedAt: "2026-06-14T00:00:00Z" })
          : null),
        fetch: vi.fn(() => Promise.resolve({ ok: true })),
      },
      clientFactory: (url: string) => new DaemonClient(url),
      promptYesNo,
    };
  }

  function makeCmd(promptYesNo?: (q: string) => Promise<boolean>): Command {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(startCommand(deps(promptYesNo)));
    return prog;
  }

  it.each([false, true])("keeps recorded daemon URL userinfo out of the UI address when json=%s", async (json) => {
    setupCandidateRig("test-rig");
    const rawHost = "alice-synthetic-secret-e9nvl@127.0.0.1";
    const nativeFetch = globalThis.fetch;
    vi.stubGlobal("fetch", ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === "/api/kernel/status") return Promise.resolve(Response.json({ kernel_state: "skipped" }));
      if (url.username) return Promise.resolve(Response.json({ status: "ok" }));
      return nativeFetch(input, init);
    }));
    try {
      const d = deps();
      d.lifecycleDeps.readFile = vi.fn((p: string) => p === STATE_FILE
        ? JSON.stringify({ pid: 123, host: rawHost, port, db: "t.sqlite", startedAt: "2026-06-14T00:00:00Z" }) : null);
      d.clientFactory = () => new DaemonClient(`http://127.0.0.1:${String(port)}`);
      const program = new Command().exitOverride().addCommand(startCommand(d));
      const { logs } = await captureLogs(() => program.parseAsync(["node", "rig", "start", "--last", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }));
      const output = logs.join("\n");
      if (json) expect(output).toContain(`"uiUrl":"http://127.0.0.1:${String(port)}"`);
      else expect(output).toContain(`UI: http://127.0.0.1:${String(port)}`);
      expect(output).not.toContain("synthetic-secret-e9nvl");
    } finally { vi.unstubAllGlobals(); }
  });

  it("preflights the loaded supervisor address for flagless rig start", async () => {
    vi.stubEnv("OPENRIG_PORT", "");
    vi.stubEnv("OPENRIG_DB", "");
    const route = vi.fn(() => Promise.reject(new Error("SUPERVISOR-REACHED")));
    const lifecycleDeps: LifecycleDeps = {
      ...mockLifecycleDeps(),
      // workspaces-06u5: a job with no bind host listens by the daemon's own rule (this suite's home: the loopback test listener).
      readLoadedSupervisorJob: () => ({ options: { port: 42762 } }),
      startViaSupervisor: route,
      fetch: () => Promise.reject(Object.assign(new Error("refused"), { code: "ECONNREFUSED" })),
    };
    const checkPort = vi.fn<(host: string, port: number) => Promise<boolean>>(() => Promise.resolve(true));
    const prog = new Command().exitOverride().addCommand(startCommand({
      lifecycleDeps, clientFactory: (url) => new DaemonClient(url), checkPort,
      preflightExec: (cmd) => Promise.resolve(cmd === "hc --version" ? `hc ${HC_TESTED_VERSION}` : ""),
    }));
    const output = await captureLogs(() => prog.parseAsync(["node", "rig", "start", "--last"]).then(() => { /* noop */ }));
    expect(checkPort).toHaveBeenCalledWith("127.0.0.1", 42762);
    expect(route).toHaveBeenCalledOnce();
    expect(output.logs.join("\n")).toContain("SUPERVISOR-REACHED");
  });

  function setupCandidateRig(name: string, opts?: { lifecycleState?: string; hasToken?: boolean }) {
    const lifecycleState = opts?.lifecycleState ?? "recoverable";
    const hasToken = opts?.hasToken ?? true;
    routes["/api/rigs/summary"] = () => [
      { id: "rig-1", name, nodeCount: 2, lifecycleState },
    ];
    routes["/api/rigs/:id"] = () => ({ sessions: [{ lastSeenAt: "2026-06-14T12:00:00Z" }] });
    // Both plan preview AND apply go through the id-based route.
    routes["/api/rigs/:id/up"] = (_req, body) => {
      if (body["plan"] === true) {
        return {
          status: "plan", mode: "restore", rigId: "rig-1", rigName: name,
          snapshot: { id: "snap-1", kind: "auto-pre-down", createdAt: "2026-06-14T11:00:00Z" },
          wouldCaptureCurrentState: false,
          nodes: [
            { logicalId: "dev.impl", intendedAction: hasToken ? "resume-original" : "awaiting-decision", ...(hasToken ? {} : { reason: "no token available" }) },
            { logicalId: "dev.qa", intendedAction: "resume-original" },
          ],
          mutated: false,
        };
      }
      return {
        status: "restored", rigId: "rig-1", rigName: name,
        rigResult: "fully_restored",
        nodes: [
          { logicalId: "dev.impl", status: hasToken ? "resumed" : "awaiting-decision", error: hasToken ? undefined : "no token available" },
          { logicalId: "dev.qa", status: "resumed" },
        ],
        warnings: [],
      };
    };
  }

  // OF-32 stage 3 review must-fix 1: rig start, which restores too, says where a fresh seat's startup files came from.
  it("rig start prints, under a seat the restore started fresh, where its startup files came from", async () => {
    setupCandidateRig("my-rig");
    const restoreRoute = must(routes["/api/rigs/:id/up"], "/api/rigs/:id/up route");
    routes["/api/rigs/:id/up"] = (req, body) => {
      const answer = restoreRoute(req, body) as Record<string, unknown>;
      if (body["plan"] === true) return answer;
      return { ...answer, nodes: [
        { logicalId: "dev.impl", status: "fresh-primed", startupSource: { kind: "spec", specSource: "/lib/t/rig.yaml", specPath: "/lib/t/rig.yaml", previousSpecVersion: "1.0.0", specVersion: "2.0.0" } },
        { logicalId: "dev.qa", status: "resumed" },
      ] };
    };
    const { logs } = await captureLogs(async () => {
      await makeCmd(vi.fn(() => Promise.resolve(true))).parseAsync(["node", "rig", "start", "--last"]);
    });
    expect(logs.indexOf("      startup files re-read from /lib/t/rig.yaml; agent 1.0.0 -> 2.0.0")).toBe(logs.indexOf("    dev.impl: fresh-primed") + 1);
  });

  // ---- HEADLESS FLAGS ----

  it("--last restores all candidates with ZERO prompts", async () => {
    setupCandidateRig("my-rig");
    const prompt = vi.fn(() => Promise.resolve(true));
    const { logs } = await captureLogs(async () => {
      await makeCmd(prompt).parseAsync(["node", "rig", "start", "--last"]);
    });
    expect(prompt).not.toHaveBeenCalled();
    const applyBodies = upBodies.filter((b) => b["plan"] !== true && b["_rigIdRoute"]);
    expect(applyBodies.length).toBeGreaterThanOrEqual(1);
    expect(must(applyBodies[0], "first apply body")["_rigIdRoute"]).toBe("rig-1");
    const output = logs.join("\n");
    expect(output).toContain("my-rig");
  });

  it("--all restores all candidates with ZERO prompts", async () => {
    setupCandidateRig("my-rig");
    const prompt = vi.fn(() => Promise.resolve(true));
    await captureLogs(async () => {
      await makeCmd(prompt).parseAsync(["node", "rig", "start", "--all"]);
    });
    expect(prompt).not.toHaveBeenCalled();
    const applyBodies = upBodies.filter((b) => b["plan"] !== true);
    expect(applyBodies.length).toBeGreaterThanOrEqual(1);
  });

  // OF-163: rig start prints a seat that came back by reattaching its adopted session as reattached, naming the session.
  it("a reattached seat prints as reattached", async () => {
    setupCandidateRig("my-rig");
    const planOrApply = must(routes["/api/rigs/:id/up"], "/api/rigs/:id/up route");
    routes["/api/rigs/:id/up"] = (req, body) => body["plan"] === true ? planOrApply(req, body) : {
      status: "restored", rigId: "rig-1", rigName: "my-rig", rigResult: "fully_restored",
      nodes: [{ logicalId: "dev.impl", status: "resumed", reattached: { sessionId: "s-1", sessionName: "person-shell" } }, { logicalId: "dev.qa", status: "resumed" }],
      warnings: [],
    };
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "start", "--last"]);
    });
    expect(logs).toContain("    dev.impl: reattached -- adopted session person-shell, which rig down left running");
    expect(logs).toContain("    dev.qa: resumed");
  });

  it("--rigs restores only the named rig", async () => {
    routes["/api/rigs/summary"] = () => [
      { id: "rig-1", name: "alpha", nodeCount: 1, lifecycleState: "recoverable" },
      { id: "rig-2", name: "beta", nodeCount: 1, lifecycleState: "recoverable" },
    ];
    routes["/api/rigs/:id"] = () => ({ sessions: [] });
    routes["/api/rigs/:id/up"] = (_req, body) => {
      if (body["plan"] === true) {
        return {
          status: "plan", mode: "restore", rigId: body["_rigId"] ?? "rig-x", rigName: "rig",
          snapshot: { id: "snap-1", kind: "auto-pre-down", createdAt: "2026-06-14T00:00:00Z" },
          wouldCaptureCurrentState: false,
          nodes: [{ logicalId: "w", intendedAction: "resume-original" }],
          mutated: false,
        };
      }
      return { status: "restored", rigResult: "fully_restored", nodes: [{ logicalId: "w", status: "resumed" }], warnings: [] };
    };

    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "start", "--rigs", "alpha"]);
    });
    const applyBodies = upBodies.filter((b) => b["plan"] !== true && b["_rigIdRoute"]);
    expect(applyBodies).toHaveLength(1);
    expect(must(applyBodies[0], "first apply body")["_rigIdRoute"]).toBe("rig-1");
  });

  // ---- COMPOSE, NOT REIMPLEMENT ----

  it("restore goes through /api/rigs/:id/up (id-based route), not a private implementation", async () => {
    setupCandidateRig("my-rig");
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "start", "--last"]);
    });
    const applyBodies = upBodies.filter((b) => b["plan"] !== true && b["_rigIdRoute"]);
    expect(applyBodies.length).toBeGreaterThanOrEqual(1);
    expect(applyBodies.some((b) => b["_rigIdRoute"] === "rig-1")).toBe(true);
  });

  // ---- TOKENLESS INCLUSION (guard rev1 discriminator) ----

  it("a tokenless rig (no resume token, restore-usable snapshot) is LISTED and previewed as awaiting-decision", async () => {
    setupCandidateRig("tokenless-rig", { hasToken: false });
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "start", "--last"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("tokenless-rig");
    expect(output).toContain("awaiting-decision");
    const applyBodies = upBodies.filter((b) => b["plan"] !== true);
    expect(applyBodies.length).toBeGreaterThanOrEqual(1);
  });

  it("a tokenless seat's headless hint is a command that works with live siblings: the per-seat launch, not `rig up --fresh`", async () => {
    setupCandidateRig("tokenless-rig", { hasToken: false });
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "start", "--last"]);
    });
    const output = logs.join("\n");
    // dev.qa resumed in the same restore, so the rig has a live seat and `rig up --existing --fresh` would 409.
    expect(output).not.toMatch(/rig up .*--fresh/);
    const advised = printedSeatLaunchCommands(output);
    expect(advised, output).toEqual([`rig seat launch 'dev.impl@tokenless-rig' --fresh --reason "<why>"`]);
    const posted = await runPrintedSeatCommand(must(advised[0], "first advised seat command"));
    expect(posted.path).toBe("/api/seat/launch/dev.impl%40tokenless-rig");
    expect(posted.body).toMatchObject({ fresh: true });
  });

  // OF-135 (review-x2 F1): another rig shares the name (running, so not a candidate): the accepted seat and the printed
  // advice both name the restored rig by its id, so the launch cannot reach the other rig's seat.
  it("an accepted fresh start on a rig whose name another rig shares launches by the rig's id", async () => {
    setupCandidateRig("tokenless-rig", { hasToken: false });
    const summary = must(routes["/api/rigs/summary"], "/api/rigs/summary route");
    routes["/api/rigs/summary"] = (req, body) => [...(summary(req, body) as unknown[]), { id: "rig-2", name: "tokenless-rig", nodeCount: 1, lifecycleState: "running" }];
    await captureLogs(async () => {
      await makeCmd(vi.fn(() => Promise.resolve(true))).parseAsync(["node", "rig", "start", "--last"]);
    });
    expect(seatPosts.map((p) => p.path)).toEqual(["/api/seat/launch/dev.impl%40rig-1"]);
  });

  // OF-152: an ARCHIVED rig whose id is this rig's name. Ids are matched across archived rigs too, so the seat ref
  // dev.impl@tokenless-rig would name the archived rig; the launch goes by this rig's id. Only the archive-aware listing has it.
  it("an accepted fresh start on a rig named like an archived rig's id launches by the rig's id", async () => {
    setupCandidateRig("tokenless-rig", { hasToken: false });
    const summary = must(routes["/api/rigs/summary"], "/api/rigs/summary route");
    routes["/api/rigs/summary?includeArchived=true"] = (req, body) => [...(summary(req, body) as unknown[]),
      { id: "tokenless-rig", name: "elsewhere", nodeCount: 0, lifecycleState: "stopped", archivedAt: "2026-10-27T00:00:00Z" }];
    await captureLogs(async () => {
      await makeCmd(vi.fn(() => Promise.resolve(true))).parseAsync(["node", "rig", "start", "--last"]);
    });
    expect(seatPosts.map((p) => p.path)).toEqual(["/api/seat/launch/dev.impl%40rig-1"]);
  });

  // The accepted seat's rig has a live sibling (dev.qa resumed), where a second whole-rig restore is refused with 409.
  it("an accepted fresh start launches that seat on its own, with the sibling live", async () => {
    setupCandidateRig("tokenless-rig", { hasToken: false });
    const prompt = vi.fn(() => Promise.resolve(true));
    const { logs } = await captureLogs(async () => {
      await makeCmd(prompt).parseAsync(["node", "rig", "start", "--last"]);
    });
    expect(prompt).toHaveBeenCalled();
    // Only the first restore; no second /api/rigs/:id/up carrying freshLogicalIds.
    expect(upBodies.filter((b) => b["plan"] !== true && b["freshLogicalIds"] !== undefined)).toEqual([]);
    expect(seatPosts).toEqual([{
      path: "/api/seat/launch/dev.impl%40tokenless-rig",
      body: { fresh: true, reason: "operator accepted fresh start at rig start" },
    }]);
    expect(logs.join("\n")).toContain("dev.impl: fresh-primed");
  });

  it.each([false, true])("preserves accepted fresh-seat refusal guidance when json=%s", async (json) => {
    setupCandidateRig("tokenless-rig", { hasToken: false });
    const refusal = { error: "outside_tailnet", message: "Denied", what_to_do: "Resolve fresh-seat peer trust." };
    seatAnswer = { status: 403, data: refusal };
    const { logs } = await captureLogs(async () => {
      await makeCmd(() => Promise.resolve(true)).parseAsync(["node", "rig", "start", "--last", ...(json ? ["--json"] : [])]);
    });
    expect(seatPosts).toHaveLength(1);
    if (json) {
      const output = must(logs.find((line) => line.startsWith("{")), "JSON log line");
      const parsed = JSON.parse(output) as { restoredRigs: { freshSeatOutcomes: { refusalBody: unknown }[] }[] };
      expect(parsed.restoredRigs[0]?.freshSeatOutcomes[0]?.refusalBody).toMatchObject(refusal);
    } else expect(logs.join("\n")).toContain(refusal.what_to_do);
  });

  it("keeps all accepted-seat outcomes in JSON when only one carries a refusal", async () => {
    setupCandidateRig("tokenless-rig", { hasToken: false });
    const restore = must(routes["/api/rigs/:id/up"], "/api/rigs/:id/up route");
    routes["/api/rigs/:id/up"] = (req, body) => {
      const answer = restore(req, body) as Record<string, unknown>;
      if (body["plan"] !== true) answer["nodes"] = [
        { logicalId: "dev.impl", status: "awaiting-decision", error: "no token" },
        { logicalId: "dev.qa", status: "awaiting-decision", error: "no token" },
      ];
      return answer;
    };
    seatAnswerForPath = (path) => path.includes("dev.impl")
      ? { status: 403, data: { error: "outside_tailnet", what_to_do: "Resolve fresh-seat peer trust." } }
      : { status: 200, data: { ok: true } };
    const { logs } = await captureLogs(async () => { await makeCmd(() => Promise.resolve(true)).parseAsync(["node", "rig", "start", "--last", "--json"]); });
    expect(seatPosts).toHaveLength(2);
    const output = must(logs.find((line) => line.startsWith("{")), "JSON log line");
    const parsed = JSON.parse(output) as { restoredRigs: { freshSeatOutcomes: { logicalId: string; ok: boolean }[] }[] };
    expect(parsed.restoredRigs[0]?.freshSeatOutcomes.map((o) => [o.logicalId, o.ok]))
      .toEqual([["dev.impl", false], ["dev.qa", true]]);
  });

  // OF-32 (N4): the accept path shows the daemon's warning and a refusal's stored-escape guidance.
  it.each([
    [{ status: 200, data: { ok: true, status: "ready", warnings: ["This rig records no spec source (fixture)."] } }, "dev.impl: warning: This rig records no spec source (fixture)."],
    [{ status: 409, data: { ok: false, code: "startup_source_unavailable", message: "gone", guidance: "run again with --startup-from stored (fixture)" } }, "dev.impl: run again with --startup-from stored (fixture)"],
  ] as const)("an accepted fresh start prints what the daemon said: %j", async (answer, line) => {
    setupCandidateRig("tokenless-rig", { hasToken: false });
    seatAnswer = answer;
    const { logs } = await captureLogs(async () => {
      await makeCmd(vi.fn(() => Promise.resolve(true))).parseAsync(["node", "rig", "start", "--last"]);
    });
    expect(logs).toContain(`    ${line}`);
  });

  it("an accepted fresh start the daemon refuses is reported with its reason (the exit code is already 1: the seat is still awaiting a decision)", async () => {
    setupCandidateRig("tokenless-rig", { hasToken: false });
    seatAnswer = { status: 409, data: { ok: false, code: "session_live", message: "A live managed occupant requires --stop." } };
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd(vi.fn(() => Promise.resolve(true))).parseAsync(["node", "rig", "start", "--last"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("dev.impl: fresh start failed for tokenless-rig (HTTP 409): session_live: A live managed occupant requires --stop.");
    expect(output).not.toContain("dev.impl: fresh-primed");
    expect(exitCode).toBe(1);
  });

  // ---- KERNEL INVARIANT ----

  it("kernel failure -> honest hard-fail, restore NOT attempted", async () => {
    routes["/api/kernel/status"] = () => ({ kernel_state: "auth_blocked", detail: "Claude not authorized" });
    setupCandidateRig("my-rig");
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "start", "--last"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("Kernel failed");
    expect(output).toContain("Cannot proceed");
    expect(exitCode).toBe(1);
    const applyBodies = upBodies.filter((b) => b["plan"] !== true);
    expect(applyBodies).toHaveLength(0);
  });

  // ---- IDEMPOTENT RERUN ----

  describe.each([
    { flag: "--last", args: ["--last"] },
    { flag: "--rigs", args: ["--rigs", "on-demand"] },
  ])("intentional stop with $flag", ({ args }) => {
    it("lists the rig and reports rig_not_stopped even when its display is healthy", async () => {
      setupCandidateRig("on-demand");
      routes["/api/rigs/summary"] = () => [{
        id: "rig-1", name: "on-demand", nodeCount: 2,
        lifecycleState: "running", restoreLifecycleState: "degraded",
      }];
      const preview = must(routes["/api/rigs/:id/up"], "/api/rigs/:id/up route");
      routes["/api/rigs/:id/up"] = (req, body) => body["plan"] === true ? preview(req, body) : {
        _httpStatus: 409, code: "rig_not_stopped", error: "Rig still has live sessions",
      };

      const { logs, exitCode } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "start", ...args, "--json"]);
      });
      expect(exitCode).toBe(1);
      const result = JSON.parse(must(logs.find((line) => line.startsWith("{")), "JSON log line")) as {
        candidates: unknown[];
        restoredRigs: unknown[];
      };
      expect(result.candidates).toEqual([{ rigName: "on-demand", lifecycleState: "degraded" }]);
      expect(result.restoredRigs).toEqual([{ rigName: "on-demand", status: "rig_not_stopped", nodes: [] }]);
      expect(upBodies.map((body) => body["plan"])).toEqual([true, false]);
    });

    it("still skips a rig that becomes fully running after the preview", async () => {
      setupCandidateRig("on-demand");
      let reads = 0;
      routes["/api/rigs/summary"] = () => [{
        id: "rig-1", name: "on-demand", nodeCount: 2, lifecycleState: "running",
        restoreLifecycleState: ++reads === 1 ? "degraded" : "running",
      }];

      const { logs, exitCode } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "start", ...args, "--json"]);
      });
      expect(exitCode ?? 0).toBe(0);
      const result = JSON.parse(must(logs.find((line) => line.startsWith("{")), "JSON log line")) as {
        candidates: unknown[];
        restoredRigs: unknown[];
      };
      expect(result.candidates).toEqual([{ rigName: "on-demand", lifecycleState: "degraded" }]);
      expect(result.restoredRigs).toEqual([{ rigName: "on-demand", status: "already_running", nodes: [] }]);
      expect(upBodies.map((body) => body["plan"])).toEqual([true]);
    });
  });

  it("already-running rig is SKIPPED (not relaunched)", async () => {
    routes["/api/rigs/summary"] = () => [
      { id: "rig-1", name: "live-rig", nodeCount: 2, lifecycleState: "running" },
    ];
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "start", "--all"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("No rigs to restore");
    expect(upBodies.filter((b) => b["plan"] !== true)).toHaveLength(0);
  });

  // ---- UI URL HONESTY ----

  it("reports UI URL only when healthz is reachable", async () => {
    routes["/api/rigs/summary"] = () => [];
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "start", "--last"]);
    });
    const output = logs.join("\n");
    expect(output).toContain(`http://127.0.0.1:${String(port)}`);
  });

  // ---- HONEST TIMEOUT ----

  it("apply-mode timeout reports in-progress/unknown + rig ps, not bare failure", async () => {
    setupCandidateRig("timeout-rig");
    // Override /api/up to throw a timeout for apply
    const throwClient = new DaemonClient(`http://127.0.0.1:${String(port)}`);
    const origPost = throwClient.post.bind(throwClient);
    throwClient.post = async (path: string, body?: unknown, opts?: Parameters<DaemonClient["post"]>[2]) => {
      const b = body as Record<string, unknown> | undefined;
      // Apply now uses the id-based route; throw on any non-plan POST to /api/rigs/:id/up.
      if ((/^\/api\/rigs\/[^/]+\/up$/.exec(path)) && b?.["plan"] !== true) {
        throw new DaemonTimeoutError("deadline exceeded");
      }
      return origPost(path, body, opts);
    };
    const d = deps();
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(startCommand({ ...d, clientFactory: () => throwClient }));

    const { logs, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "start", "--last"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("timed out");
    expect(output).toContain("may still be processing");
    expect(output).toContain("rig ps");
    expect(exitCode).toBe(1);
  });

  it.each([false, true])("reports a refused apply as not sent (json=%s)", async (json) => {
    setupCandidateRig("refused-rig");
    const client = new DaemonClient(`http://127.0.0.1:${String(port)}`);
    const original = client.post.bind(client);
    client.post = async (path, body, opts) => {
      if (/^\/api\/rigs\/[^/]+\/up$/.test(path) && (body as Record<string, unknown> | undefined)?.["plan"] !== true) {
        const error = new DaemonConnectionError("connection refused (ECONNREFUSED)", "ECONNREFUSED");
        error.provablyNotSent = true;
        throw error;
      }
      return original(path, body, opts);
    };
    const program = new Command().exitOverride().addCommand(startCommand({ ...deps(), clientFactory: () => client }));
    const { logs, exitCode } = await captureLogs(() => program.parseAsync(["node", "rig", "start", "--last", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }));
    const output = logs.join("\n");
    expect(output).toMatch(/not sent/i);
    expect(output).toContain("ECONNREFUSED");
    expect(output).not.toMatch(/timed out|timeout/i);
    expect(exitCode).toBe(1);
    if (json) expect(JSON.parse(must(logs.find((line) => line.startsWith("{")), "JSON log line"))).toMatchObject({ restoredRigs: [{ rigName: "refused-rig", status: "error", nodes: [] }] });
  });

  it("reports a lost connection as an unknown outcome, not a timeout or unsent request", async () => {
    setupCandidateRig("unknown-rig");
    const client = new DaemonClient(`http://127.0.0.1:${String(port)}`);
    const original = client.post.bind(client);
    client.post = async (path, body, opts) => {
      if (/^\/api\/rigs\/[^/]+\/up$/.test(path) && (body as Record<string, unknown> | undefined)?.["plan"] !== true) {
        const error = new DaemonConnectionError("connection reset (ECONNRESET)", "ECONNRESET");
        error.writeOutcome = "unknown";
        throw error;
      }
      return original(path, body, opts);
    };
    const program = new Command().exitOverride().addCommand(startCommand({ ...deps(), clientFactory: () => client }));
    const { logs, exitCode } = await captureLogs(() => program.parseAsync(["node", "rig", "start", "--last"]).then(() => { /* noop */ }));
    const output = logs.join("\n");
    expect(output).toContain("ECONNRESET");
    expect(output).toContain("may still be processing");
    expect(output).toContain("rig ps");
    expect(output).not.toMatch(/timed out|timeout|not sent/i);
    expect(exitCode).toBe(1);
  });

  it("reports an unverified owner as not sent, not a timeout", async () => {
    setupCandidateRig("refused-rig");
    const client = new DaemonClient(`http://127.0.0.1:${String(port)}`);
    const original = client.post.bind(client);
    client.post = async (path: string, body?: unknown, opts?: Parameters<DaemonClient["post"]>[2]) => {
      if ((/^\/api\/rigs\/[^/]+\/up$/.exec(path)) && (body as Record<string, unknown> | undefined)?.["plan"] !== true) {
        throw new (await import("../src/peer-uid-unverified.js")).PeerUidUnverifiedError("http://127.0.0.1:1");
      }
      return original(path, body, opts);
    };
    const program = new Command().exitOverride().addCommand(startCommand({ ...deps(), clientFactory: () => client }));
    const { logs } = await captureLogs(async () => { await program.parseAsync(["node", "rig", "start", "--last"]); });
    const output = logs.join("\n");
    expect(output).toContain("request were not sent");
    expect(output).not.toContain("may still be processing");
  });

  // ---- NO NEW STATUS TERMS ----

  it("only the five slice-02 terms appear in restore output (no new term invented)", async () => {
    const validTerms = ["resumed", "fresh-primed", "awaiting-decision", "attention_required", "failed"];
    routes["/api/rigs/summary"] = () => [{ id: "r1", name: "term-rig", nodeCount: 3, lifecycleState: "recoverable" }];
    routes["/api/rigs/:id"] = () => ({ sessions: [] });
    routes["/api/rigs/:id/up"] = (_req, body) => {
      if (body["plan"] === true) {
        return {
          status: "plan", mode: "restore", rigId: "r1", rigName: "term-rig",
          snapshot: { id: "s1", kind: "auto-pre-down", createdAt: "2026-06-14T00:00:00Z" },
          wouldCaptureCurrentState: false,
          nodes: [
            { logicalId: "a", intendedAction: "resume-original" },
            { logicalId: "b", intendedAction: "awaiting-decision", reason: "no token" },
            { logicalId: "c", intendedAction: "fresh-primed" },
          ],
          mutated: false,
        };
      }
      return {
        status: "restored", rigResult: "partially_restored",
        nodes: [
          { logicalId: "a", status: "resumed" },
          { logicalId: "b", status: "awaiting-decision", error: "no token" },
          { logicalId: "c", status: "fresh-primed" },
        ],
        warnings: [],
      };
    };

    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "start", "--last"]);
    });
    const output = logs.join("\n");
    const statusMatches = output.match(/\b(resumed|fresh-primed|awaiting-decision|attention_required|failed)\b/g) ?? [];
    for (const term of statusMatches) {
      expect(validTerms).toContain(term);
    }
  });

  // ---- SAME-NAME RIG CANDIDATE DISCOVERY (guard BLOCKING f359e3a3) ----

  it("two stopped rigs with the same name are BOTH listed as candidates (id-grounded preview, no ambiguous_name drop)", async () => {
    routes["/api/rigs/summary"] = () => [
      { id: "rig-1", name: "foo", nodeCount: 1, lifecycleState: "detached" },
      { id: "rig-2", name: "foo", nodeCount: 1, lifecycleState: "detached" },
    ];
    routes["/api/rigs/:id"] = () => ({ sessions: [] });
    routes["/api/rigs/:id/up"] = (_req, body) => {
      if (body["plan"] === true || body["_rigId"]) {
        if (body["plan"] === true) {
          return {
            status: "plan", mode: "restore",
            rigId: body["_rigId"] ?? "unknown", rigName: "foo",
            snapshot: { id: "s1", kind: "auto-pre-down", createdAt: "2026-06-14T00:00:00Z" },
            wouldCaptureCurrentState: false,
            nodes: [{ logicalId: "w", intendedAction: "resume-original" }],
            mutated: false,
          };
        }
        return {
          status: "restored", rigResult: "fully_restored",
          nodes: [{ logicalId: "w", status: "resumed" }],
          warnings: [],
        };
      }
      return {
        status: "restored", rigResult: "fully_restored",
        nodes: [{ logicalId: "w", status: "resumed" }],
        warnings: [],
      };
    };
    // Name-based /api/up would return ambiguous_name 409 for same-name rigs;
    // rig start should never reach this path for restore since it uses id-based route.
    routes["/api/up"] = () => ({
      _httpStatus: 409,
      error: 'Multiple rigs named "foo" found',
      code: "ambiguous_name",
    });

    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "start", "--all"]);
    });
    const output = logs.join("\n");
    // Both should appear — never "No rigs to restore".
    expect(output).not.toContain("No rigs to restore");
    expect(output).not.toContain("ambiguous_name");
    // The id-based route was used for both preview AND apply.
    const idBodies = upBodies.filter((b) => b["_rigIdRoute"]);
    expect(idBodies.length).toBeGreaterThanOrEqual(4); // 2 plan + 2 apply
    expect(idBodies.some((b) => b["_rigIdRoute"] === "rig-1")).toBe(true);
    expect(idBodies.some((b) => b["_rigIdRoute"] === "rig-2")).toBe(true);
    // Name-based /api/up was NOT called for restore.
    const nameBodies = upBodies.filter((b) => !b["_rigIdRoute"]);
    expect(nameBodies).toHaveLength(0);
  });

  // ---- PREVIEW ERROR STATE (guard BLOCKING bfed4ce3) ----

  it.each([false, true])("start lists refusal guidance when the summary is refused (json=%s)", async (json) => {
    summaryRefusal = { error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" };
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "start", "--all", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }));
    expect(logs.join("\n")).toContain("Connect to the trusted tailnet first");
    if (json) expect(JSON.parse(must(logs.find(line => line.startsWith("{")), "JSON log line"))).toMatchObject({ what_to_do: "Connect to the trusted tailnet first" });
    expect(exitCode).toBe(1);
  });

  it.each([false, true])("start preserves refusal guidance from preview (json=%s)", async (json) => {
    setupCandidateRig("test-rig");
    routes["/api/rigs/:id/up"] = () => ({ _httpStatus: 403, error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" });
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "start", "--all", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }));
    expect(logs.join("\n")).toContain("Connect to the trusted tailnet first");
    if (json) expect(JSON.parse(must(logs.find(line => line.startsWith("{")), "JSON log line"))).toMatchObject({ previewErrors: [{ what_to_do: "Connect to the trusted tailnet first" }] });
    expect(exitCode).toBe(1);
  });

  it.each([false, true])("start preserves refusal guidance from restore (json=%s)", async (json) => {
    setupCandidateRig("test-rig");
    const preview = must(routes["/api/rigs/:id/up"], "/api/rigs/:id/up route");
    routes["/api/rigs/:id/up"] = (req, body) => body["plan"] ? preview(req, body) : ({ _httpStatus: 403, error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" });
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "start", "--all", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }));
    expect(logs.join("\n")).toContain("Connect to the trusted tailnet first");
    if (json) expect(JSON.parse(must(logs.find(line => line.startsWith("{")), "JSON log line"))).toMatchObject({ restoredRigs: [{ what_to_do: "Connect to the trusted tailnet first" }] });
    expect(exitCode).toBe(1);
  });

  it("preview 500 error under --json -> JSON contains previewErrors + exit 1, not clean empty candidates", async () => {
    routes["/api/rigs/summary"] = () => [
      { id: "err-rig-1", name: "broken-rig", nodeCount: 1, lifecycleState: "detached" },
    ];
    routes["/api/rigs/:id"] = () => ({ sessions: [] });
    routes["/api/rigs/:id/up"] = () => ({
      _httpStatus: 500,
      error: "internal server error",
      code: "restore_error",
    });

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "start", "--all", "--json"]);
    });
    const jsonLine = must(logs.find((l) => l.startsWith("{")), "JSON log line");
    const parsed = JSON.parse(jsonLine) as {
      status: string;
      previewErrors: { rigName: string; code: string }[];
      candidates: unknown[];
    };
    expect(parsed.status).toBe("started_with_errors");
    expect(parsed.previewErrors).toBeDefined();
    expect(parsed.previewErrors.length).toBe(1);
    const firstPreviewError = must(parsed.previewErrors[0], "first preview error");
    expect(firstPreviewError.rigName).toBe("broken-rig");
    expect(firstPreviewError.code).toBe("restore_error");
    expect(parsed.candidates).toHaveLength(0);
    expect(exitCode).toBe(1);
  });

  it("mixed case: rig A restores cleanly + rig B preview 500 -> JSON started_with_errors + previewErrors + exit 1", async () => {
    routes["/api/rigs/summary"] = () => [
      { id: "rig-ok", name: "ok-rig", nodeCount: 1, lifecycleState: "detached" },
      { id: "rig-err", name: "err-rig", nodeCount: 1, lifecycleState: "detached" },
    ];
    routes["/api/rigs/:id"] = () => ({ sessions: [] });
    routes["/api/rigs/:id/up"] = (_req, body) => {
      if (body["_rigId"] === "rig-ok") {
        return {
          status: "plan", mode: "restore", rigId: "rig-ok", rigName: "ok-rig",
          snapshot: { id: "s1", kind: "auto-pre-down", createdAt: "2026-06-14T00:00:00Z" },
          wouldCaptureCurrentState: false,
          nodes: [{ logicalId: "w", intendedAction: "resume-original" }],
          mutated: false,
        };
      }
      return { _httpStatus: 500, error: "internal server error", code: "restore_error" };
    };
    routes["/api/up"] = () => ({
      status: "restored", rigResult: "fully_restored",
      nodes: [{ logicalId: "w", status: "resumed" }],
      warnings: [],
    });

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "start", "--all", "--json"]);
    });
    const jsonLine = must(logs.find((l) => l.startsWith("{")), "JSON log line");
    const parsed = JSON.parse(jsonLine) as {
      status: string;
      previewErrors: { rigName: string }[];
      restoredRigs: { rigName: string }[];
    };
    expect(parsed.status).toBe("started_with_errors");
    expect(parsed.previewErrors).toBeDefined();
    expect(parsed.previewErrors.some((e) => e.rigName === "err-rig")).toBe(true);
    expect(parsed.restoredRigs.some((r) => r.rigName === "ok-rig")).toBe(true);
    expect(exitCode).toBe(1);
  });

  // ---- NON-2XX ERROR HANDLING (guard BLOCKING 25661f72) ----

  // saved_row_damaged (review N2): the daemon refuses a restore whose seat row is damaged; the exit code must say so too.
  it.each(["rig_not_stopped", "saved_row_damaged"])("non-2xx /api/up (%s) -> honest error output, nonzero exit, not undefined success", async (refusalCode) => {
    routes["/api/rigs/summary"] = () => [{ id: "r1", name: "live-rig", nodeCount: 1, lifecycleState: "detached" }];
    routes["/api/rigs/:id"] = () => ({ sessions: [] });
    let planDone = false;
    routes["/api/up"] = (_req, body) => {
      if (body["plan"] === true && !planDone) {
        planDone = true;
        return {
          status: "plan", mode: "restore", rigId: "r1", rigName: "live-rig",
          snapshot: { id: "s1", kind: "auto-pre-down", createdAt: "2026-06-14T00:00:00Z" },
          wouldCaptureCurrentState: false,
          nodes: [{ logicalId: "w", intendedAction: "resume-original" }],
          mutated: false,
        };
      }
      // Apply returns 409 rig_not_stopped (simulate live sessions blocking restore).
      return "__409__";
    };
    // Override server to return 409 for the apply call.
    server.removeAllListeners("request");
    server.on("request", (req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => { raw += c.toString("utf8"); });
      req.on("end", () => {
        const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
        const url = req.url ?? "";
        const method = req.method ?? "GET";
        if (method === "GET" && url === "/healthz") { res.writeHead(200).end(JSON.stringify({ ok: true })); return; }
        if (method === "GET" && url === "/api/kernel/status") { res.writeHead(200).end(JSON.stringify({ kernel_state: "ready" })); return; }
        if (method === "GET" && (url === "/api/rigs/summary" || url === "/api/rigs/summary?includeArchived=true")) { res.writeHead(200).end(JSON.stringify(must(routes["/api/rigs/summary"], "/api/rigs/summary route")(req, body))); return; }
        if (method === "GET" && (/^\/api\/rigs\/[^/]+$/.exec(url))) { res.writeHead(200).end(JSON.stringify({ sessions: [] })); return; }
        const rigUpMatch2 = method === "POST" && (/^\/api\/rigs\/([^/]+)\/up$/.exec(url));
        if (rigUpMatch2) {
          upBodies.push({ ...body, _rigIdRoute: rigUpMatch2[1] });
          if (body["plan"] === true) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              status: "plan", mode: "restore", rigId: rigUpMatch2[1], rigName: "live-rig",
              snapshot: { id: "s1", kind: "auto-pre-down", createdAt: "2026-06-14T00:00:00Z" },
              wouldCaptureCurrentState: false,
              nodes: [{ logicalId: "w", intendedAction: "resume-original" }],
              mutated: false,
            }));
          } else {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Rig r1 is refused", code: refusalCode }));
          }
          return;
        }
        res.writeHead(404).end();
      });
    });

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "start", "--last"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("live-rig");
    expect(output).toContain(refusalCode);
    expect(output).not.toContain("undefined");
    expect(exitCode).toBe(1);

    // Restore the original server handler for subsequent tests.
    server.removeAllListeners("request");
    server.on("request", (req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => { raw += c.toString("utf8"); });
      req.on("end", () => {
        const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
        const url = req.url ?? "";
        const method = req.method ?? "GET";
        if (method === "GET" && url === "/healthz") { res.writeHead(200).end(JSON.stringify({ ok: true })); return; }
        if (method === "GET" && url === "/api/kernel/status") { const h = routes["/api/kernel/status"]; res.writeHead(200).end(JSON.stringify(h ? h(req, body) : { kernel_state: "ready" })); return; }
        if (method === "GET" && (url === "/api/rigs/summary" || url === "/api/rigs/summary?includeArchived=true")) { const h = routes["/api/rigs/summary"]; res.writeHead(200).end(JSON.stringify(h ? h(req, body) : [])); return; }
        if (method === "GET" && (/^\/api\/rigs\/[^/]+$/.exec(url))) { const h = routes["/api/rigs/:id"]; res.writeHead(200).end(JSON.stringify(h ? h(req, body) : { sessions: [] })); return; }
        if (method === "POST" && url === "/api/up") { upBodies.push(body); const h = routes["/api/up"]; const d = h ? h(req, body) : {}; res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(d)); return; }
        const rigUpRestore = method === "POST" && (/^\/api\/rigs\/([^/]+)\/up$/.exec(url));
        if (rigUpRestore) { upBodies.push({ ...body, _rigIdRoute: rigUpRestore[1] }); const h = routes["/api/rigs/:id/up"] ?? routes["/api/up"]; const d = h ? h(req, { ...body, _rigId: rigUpRestore[1] }) : {}; res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(d)); return; }
        res.writeHead(404).end();
      });
    });
  });

  it("partially_restored rigResult -> nonzero exit (not treated as clean)", async () => {
    setupCandidateRig("partial-rig");
    // Override both plan and apply to return partially_restored on apply.
    routes["/api/rigs/:id/up"] = (_req, body) => {
      if (body["plan"] === true) {
        return {
          status: "plan", mode: "restore", rigId: "rig-1", rigName: "partial-rig",
          snapshot: { id: "s1", kind: "auto-pre-down", createdAt: "2026-06-14T00:00:00Z" },
          wouldCaptureCurrentState: false,
          nodes: [{ logicalId: "dev.impl", intendedAction: "resume-original" }],
          mutated: false,
        };
      }
      return {
        status: "restored", rigResult: "partially_restored",
        nodes: [{ logicalId: "dev.impl", status: "fresh-primed" }],
        warnings: [],
      };
    };

    const { exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "start", "--last"]);
    });
    expect(exitCode).toBe(1);
  });

  // ---- JSON OUTPUT ----

  it("--json outputs structured result", async () => {
    setupCandidateRig("json-rig");
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "start", "--last", "--json"]);
    });
    const jsonLine = must(logs.find((l) => l.startsWith("{")), "JSON log line");
    const parsed = JSON.parse(jsonLine) as {
      status: string;
      restoredRigs: { rigName: string }[];
    };
    expect(parsed.status).toBe("started");
    expect(parsed.restoredRigs).toBeDefined();
    expect(parsed.restoredRigs.length).toBeGreaterThanOrEqual(1);
    expect(must(parsed.restoredRigs[0], "first restored rig").rigName).toBe("json-rig");
  });
});

// S20 (r2 NOT-CLEAR at 95150982d, blocker repair): `rig start`'s daemon auto-start ran
// the pre-S20 predicate, converting env-sourced daemon.host (ENV_MAP ← OPENRIG_HOST —
// exactly the injected routing state a managed environment carries) into explicit bind
// intent. Equivalent coverage to the up-side pin: routing env creates NO intent and
// never crosses into the spawned daemon env.
describe("S20 — start auto-start: routing env never becomes bind intent", () => {
  it("env-sourced OPENRIG_HOST through rig start creates NO bind intent (no OPENRIG_BIND_HOST, routing scrubbed)", async () => {
    const savedHost = process.env["OPENRIG_HOST"];
    process.env["OPENRIG_HOST"] = "100.64.55.66"; // the distinct-value discriminator
    let spawnedEnv: Record<string, string> = {};
    let daemonStarted = false;
    const lifecycleDeps: LifecycleDeps = {
      ...mockLifecycleDeps(),
      exists: vi.fn(() => false),
      spawn: vi.fn((_cmd, _args, opts) => {
        daemonStarted = true;
        spawnedEnv = (opts as { env: Record<string, string> }).env;
        // The pin's subject IS this env — abort the command here so the later
        // kernel/restore phases (real-URL polls, other pins' turf) never run.
        throw new Error("SENTINEL-CAPTURED");
      }),
      fetch: vi.fn((url: string) => {
        if (!daemonStarted) return Promise.reject(new Error(`refused:${url}`));
        return Promise.resolve({ ok: url.includes("/healthz") });
      }),
    };
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(startCommand({
      lifecycleDeps,
      // The pin ends at the SPAWN ENV — abort the post-start flow immediately with a
      // sentinel so kernel/restore polling never runs (their loops are other pins' turf).
      clientFactory: () => asDaemonClient({
        post: vi.fn(() => { return Promise.reject(new Error("SENTINEL-STOP")); }),
        get: vi.fn(() => { return Promise.reject(new Error("SENTINEL-STOP")); }),
      }),
      preflightExec: (cmd: string) => Promise.resolve((cmd === "hc --version" ? `hc ${HC_TESTED_VERSION}` : "")),
      promptYesNo: () => Promise.resolve(false),
    }));
    try {
      await captureLogs(async () => {
        try { await prog.parseAsync(["node", "rig", "start", "--last"]); } catch { /* restore-path errors are not this pin */ }
      });
      expect(daemonStarted).toBe(true); // the auto-start branch actually ran
      expect(spawnedEnv["OPENRIG_BIND_HOST"]).toBeUndefined(); // no intent minted from routing env
      expect(spawnedEnv["OPENRIG_HOST"]).toBeUndefined();      // and the routing var never crosses
    } finally {
      if (savedHost === undefined) delete process.env["OPENRIG_HOST"];
      else process.env["OPENRIG_HOST"] = savedHost;
    }
  }, 30_000);
});
