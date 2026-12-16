import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import http from "node:http";
import { Command } from "commander";
import { chatroomCommand, type ChatroomHcDeps, type HcRunResult } from "../src/commands/chatroom.js";
import { DaemonClient, DaemonConnectionError, DaemonResponseError, DaemonTimeoutError, type DaemonResponse } from "../src/client.js";
import { stubChildProcess } from "./helpers/stub-child-process.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
import { ulid } from "ulid";

function mockLifecycleDeps(): LifecycleDeps {
  return { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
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

async function captureLogs(fn: () => Promise<unknown>): Promise<{ logs: string[]; exitCode: number | undefined }> {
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

function runningDeps(port: number): StatusDeps {
  return {
    lifecycleDeps: {
      ...mockLifecycleDeps(),
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-04-01T00:00:00Z" });
        return null;
      }),
      fetch: vi.fn(() => Promise.resolve({ ok: true })),
    },
    clientFactory: (baseUrl) => new DaemonClient(baseUrl),
  };
}

describe("Chatroom CLI", () => {
  it.each([
    ["send", ["send", "my-rig", "hello"], "/chat/send"],
    ["history", ["history", "my-rig"], "/chat/history"],
    ["history JSON", ["history", "my-rig", "--json"], "/chat/history"],
    ["topic", ["topic", "my-rig", "news"], "/chat/topic"],
    ["wait", ["wait", "my-rig", "--timeout", "1"], "/chat/history"],
    ["wait JSON", ["wait", "my-rig", "--timeout", "1", "--json"], "/chat/history"],
    ["clear", ["clear", "my-rig"], "/chat/clear"],
  ])("hwzc: %s keeps chat endpoint 403 refusal guidance", async (_name, args, endpoint) => {
    const body = { error: "outside_tailnet", what_to_do: "Connect the violet observatory." };
    const calls: string[] = [];
    const client = asDaemonClient({
      get: (path: string) => { calls.push(path); return Promise.resolve(path === "/api/rigs/summary" ? { status: 200, data: [{ id: "rig-1", name: "my-rig" }] } : { status: 403, data: body }); },
      post: (path: string) => { calls.push(path); return Promise.resolve({ status: 403, data: body }); },
    });
    const command = new Command().addCommand(chatroomCommand({ ...runningDeps(port), clientFactory: () => client }));
    const result = await captureLogs(async () => { await command.parseAsync(["node", "rig", "chatroom", ...args]); });
    expect(calls.some((path) => path.includes(endpoint))).toBe(true);
    expect(result.exitCode).toBe(1);
    if (args.includes("--json")) {
      const [firstLog] = result.logs;
      if (firstLog === undefined) throw new Error("Expected JSON log output");
      expect(JSON.parse(firstLog)).toMatchObject({ ok: false, ...body });
    }
    expect(result.logs.join("\n")).toContain(body.what_to_do);
  });
  it.each([
    ["send", ["send", "my-rig", "hello"]], ["history", ["history", "my-rig"]],
    ["watch", ["watch", "my-rig"]], ["topic", ["topic", "my-rig", "news"]],
    ["wait", ["wait", "my-rig"]], ["clear", ["clear", "my-rig"]],
    ["history JSON", ["history", "my-rig", "--json"]], ["wait JSON", ["wait", "my-rig", "--json"]],
  ])("hwzc: %s keeps rig-resolution 403 refusal guidance", async (_name, args) => {
    const body = { error: "outside_tailnet", what_to_do: "Connect the violet observatory." };
    const calls: string[] = [];
    const client = asDaemonClient({ get: (path: string) => { calls.push(path); return Promise.resolve({ status: 403, data: body }); } });
    const command = new Command().addCommand(chatroomCommand({ ...runningDeps(port), clientFactory: () => client }));
    const result = await captureLogs(async () => { await command.parseAsync(["node", "rig", "chatroom", ...args]); });
    expect(calls).toEqual(["/api/rigs/summary"]);
    expect(result.exitCode).toBe(1);
    if (args.includes("--json")) {
      const [firstLog] = result.logs;
      if (firstLog === undefined) throw new Error("Expected JSON log output");
      expect(JSON.parse(firstLog)).toMatchObject({ ok: false, ...body });
    }
    expect(result.logs.join("\n")).toContain(body.what_to_do);
  });
  let server: http.Server;
  let port: number;

  const rigSummary = [
    { id: "rig-1", name: "my-rig", nodeCount: 2 },
  ];

  // Use ULID-like IDs (time-ordered, all starting with 01KN — well before any current ULID)
  const chatMessages = [
    { id: "01KN000000AA00000000000001", rigId: "rig-1", sender: "alice", kind: "message", body: "hello", topic: null, createdAt: "2026-03-31T10:00:00Z" },
    { id: "01KN000000AA00000000000002", rigId: "rig-1", sender: "bob", kind: "message", body: "world", topic: null, createdAt: "2026-03-31T10:01:00Z" },
  ];

  const capturedUrls: string[] = [];
  // Mutable list for dynamic injection during wait tests
  const dynamicMessages: typeof chatMessages[0][] = [];
  let historyFailure: { status: number; body: Record<string, unknown> | null } | null = null;
  let historyDelayMs = 0;
  let historyDelayStage: "headers" | "body" = "body";
  let canceledHistoryResponses = 0;
  // History requests to drop by destroying the socket, as a restarting daemon would.
  let historyDrops = 0;
  let watchAuthorization: string | undefined;

  beforeEach(() => { historyFailure = null; historyDelayMs = 0; canceledHistoryResponses = 0; historyDrops = 0; });

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = req.url ?? "";
      capturedUrls.push(url);
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      req.on("end", () => {
        if (url === "/api/rigs/summary") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(rigSummary));
          return;
        }

        if (url.includes("/chat/send") && req.method === "POST") {
          const parsed = JSON.parse(body) as { sender?: string; body?: string };
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: "msg-new", rigId: "rig-1", sender: parsed.sender, kind: "message", body: parsed.body, topic: null, createdAt: "2026-03-31T10:05:00Z" }));
          return;
        }

        if (url.includes("/chat/history")) {
          if (historyDrops > 0) {
            historyDrops--;
            req.socket.destroy();
            return;
          }
          if (historyFailure) {
            res.writeHead(historyFailure.status, { "Content-Type": "application/json" });
            res.end(JSON.stringify(historyFailure.body));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          const urlObj = new URL(url, `http://localhost:${String(port)}`);
          const senderFilter = urlObj.searchParams.get("sender");
          const afterFilter = urlObj.searchParams.get("after");
          let filtered = [...chatMessages, ...dynamicMessages];
          if (afterFilter) {
            filtered = filtered.filter(m => m.id > afterFilter);
          }
          if (senderFilter) {
            filtered = filtered.filter(m => m.sender === senderFilter);
          }
          if (historyDelayMs > 0) {
            if (historyDelayStage === "body") res.flushHeaders();
            const timer = setTimeout(() => res.end(JSON.stringify(filtered)), historyDelayMs);
            res.once("close", () => {
              if (!res.writableEnded) canceledHistoryResponses++;
              clearTimeout(timer);
            });
          } else res.end(JSON.stringify(filtered));
          return;
        }

        if (url.includes("/chat/topic") && req.method === "POST") {
          const parsed = JSON.parse(body) as { sender?: string; body?: string; topic?: string };
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: "msg-topic", rigId: "rig-1", sender: parsed.sender, kind: "topic", body: parsed.body ?? "", topic: parsed.topic, createdAt: "2026-03-31T10:06:00Z" }));
          return;
        }

        if (url.includes("/chat/clear") && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, deleted: 2 }));
          return;
        }

        if (url.includes("/chat/watch")) {
          watchAuthorization = req.headers.authorization;
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive" });
          res.write(`data: ${JSON.stringify({ id: "msg-1", sender: "alice", kind: "message", body: "streamed", createdAt: "2026-03-31T10:00:00Z" })}\n\n`);
          setTimeout(() => res.end(), 50);
          return;
        }

        res.writeHead(404).end();
      });
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => { server.close(); });

  function makeCmd(): Command {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(chatroomCommand(runningDeps(port)));
    return prog;
  }

  it("chatroom send derives the sender from the seat env — echoes the derived seat, NOT the retired 'cli' default", async () => {
    // P21: --sender is deprecated + ignored; the daemon derives the sender from the X-OpenRig-Session
    // header (stamped from the seat env). The local echo now reflects that derived seat, never 'cli'.
    const saved = process.env["OPENRIG_SESSION_NAME"];
    process.env["OPENRIG_SESSION_NAME"] = "alice@my-rig";
    try {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "chatroom", "send", "my-rig", "hello world"]);
      });
      expect(logs.join("\n")).toContain("[alice@my-rig] hello world");
      expect(logs.join("\n")).not.toContain("[cli]");
    } finally {
      if (saved === undefined) delete process.env["OPENRIG_SESSION_NAME"];
      else process.env["OPENRIG_SESSION_NAME"] = saved;
    }
  });

  it("chatroom history prints chronological", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "chatroom", "history", "my-rig"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("[alice] hello");
    expect(output).toContain("[bob] world");
  });

  it("chatroom history --json prints JSON", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "chatroom", "history", "my-rig", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n")) as { sender: string }[];
    expect(Array.isArray(parsed)).toBe(true);
    const [first] = parsed;
    if (!first) throw new Error("Expected at least one history message");
    expect(first.sender).toBe("alice");
  });

  it("chatroom topic creates marker", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "chatroom", "topic", "my-rig", "standup"]);
    });
    expect(logs.join("\n")).toContain("--- topic: standup ---");
  });

  // workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no token"): the stream carries no token, a leftover variable ignored. The streamed line proves the request reached the server.
  it("chatroom watch streams from the local daemon with no token", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "fixture-watch-leftover");
    watchAuthorization = undefined;
    try {
      const { logs } = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "chatroom", "watch", "my-rig"]); });
      expect(logs.join("\n")).toContain("[alice] streamed");
      expect(watchAuthorization).toBeUndefined();
    } finally { vi.unstubAllEnvs(); }
  });

  it("chatroom watch prints streamed messages", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "chatroom", "watch", "my-rig"]);
    });
    expect(logs.join("\n")).toContain("[alice] streamed");
  });

  it("chatroom send with ambiguous rig name shows error with guidance", async () => {
    // Override to return ambiguous rigs
    const ambiguousSummary = [
      { id: "rig-1", name: "my-rig", nodeCount: 2 },
      { id: "rig-2", name: "my-rig", nodeCount: 1 },
    ];

    const ambiguousServer = http.createServer((req, res) => {
      const url = req.url ?? "";
      req.on("data", () => { /* drain request body */ });
      req.on("end", () => {
        if (url === "/api/rigs/summary") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(ambiguousSummary));
          return;
        }
        res.writeHead(404).end();
      });
    });
    const ambiguousPort = await new Promise<number>((resolve) => {
      ambiguousServer.listen(0, "127.0.0.1", () => {
        resolve((ambiguousServer.address() as { port: number }).port);
      });
    });

    const ambiguousCmd = new Command();
    ambiguousCmd.exitOverride();
    ambiguousCmd.addCommand(chatroomCommand(runningDeps(ambiguousPort)));

    const { logs, exitCode } = await captureLogs(async () => {
      await ambiguousCmd.parseAsync(["node", "rig", "chatroom", "send", "my-rig", "hello"]);
    });

    ambiguousServer.close();
    expect(logs.join("\n")).toContain("ambiguous");
    expect(exitCode).toBe(1);
  });

  describe("watch in a dedicated hc terminal", () => {
    // Recipe restated independently of the source: cr- + first 24 hex of sha256("my-rig") (shasum -a 256).
    const MY_RIG_TERMINAL = "cr-951006fa75ef7730ec3258ce";

    function fakeHc(result: Partial<HcRunResult> = {}) {
      const calls: string[][] = [];
      const deps: ChatroomHcDeps = {
        coreListening: () => Promise.resolve(true),
        runHc: (args) => { calls.push(args); return { status: 0, stdout: "{}", stderr: "", ...result }; },
        selfArgv: () => ["/abs/node", "/abs/rig.js"],
      };
      return { calls, deps };
    }

    function watchCmd(deps: ChatroomHcDeps, port_: number = port): Command {
      const prog = new Command();
      prog.exitOverride();
      prog.addCommand(chatroomCommand(runningDeps(port_), deps));
      return prog;
    }

    it("--terminal starts the watch with hc run, one argv element per value and no shell", async () => {
      const { calls, deps } = fakeHc();
      const { logs, exitCode } = await captureLogs(async () => {
        await watchCmd(deps).parseAsync(["node", "rig", "chatroom", "watch", "my-rig", "--terminal"]);
      });
      expect(calls).toEqual([[
        "run", "--json", "--bg", "--no-parent", "--no-notify", "--outlive-parent",
        "--name", MY_RIG_TERMINAL, "--label", "openrig.chatroom=my-rig", "--",
        "/usr/bin/env", `OPENRIG_URL=http://127.0.0.1:${String(port)}`, "/abs/node", "/abs/rig.js", "chatroom", "watch", "my-rig",
      ]]);
      expect(logs.join("\n")).toContain(`Started watch in hc terminal: ${MY_RIG_TERMINAL}`);
      expect(logs.join("\n")).toContain(`hc attach ${MY_RIG_TERMINAL}`);
      expect(logs.join("\n")).not.toContain("tmux");
      expect(exitCode).toBeUndefined();
    });

    it("--tmux is a hidden alias that behaves exactly as --terminal", async () => {
      const viaTerminal = fakeHc();
      const viaTmux = fakeHc();
      await captureLogs(async () => { await watchCmd(viaTerminal.deps).parseAsync(["node", "rig", "chatroom", "watch", "my-rig", "--terminal"]); });
      await captureLogs(async () => { await watchCmd(viaTmux.deps).parseAsync(["node", "rig", "chatroom", "watch", "my-rig", "--tmux"]); });
      expect(viaTmux.calls.length).toBe(1);
      expect(viaTmux.calls).toEqual(viaTerminal.calls);
      const watchCmdObj = chatroomCommand(runningDeps(port), viaTmux.deps).commands.find((c) => c.name() === "watch");
      if (!watchCmdObj) throw new Error("Expected watch subcommand");
      const help = watchCmdObj.helpInformation();
      expect(help).toContain("--terminal");
      expect(help).not.toContain("--tmux");
    });

    it("--terminal with no hc core listening refuses and never runs hc (F6: `hc run` would start a core in this shell's env)", async () => {
      const { calls, deps } = fakeHc();
      const { logs, exitCode } = await captureLogs(async () => {
        await watchCmd({ ...deps, coreListening: () => Promise.resolve(false) }).parseAsync(["node", "rig", "chatroom", "watch", "my-rig", "--terminal"]);
      });
      expect(calls).toEqual([]);
      expect(logs.join("\n")).toContain("No hc core is running");
      expect(logs.join("\n")).not.toContain("Started");
      expect(exitCode).toBe(1);
    });

    it("a plain watch never calls hc", async () => {
      const { calls, deps } = fakeHc();
      await captureLogs(async () => { await watchCmd(deps).parseAsync(["node", "rig", "chatroom", "watch", "my-rig"]); });
      expect(calls).toEqual([]);
    });

    it("an unknown rig never calls hc", async () => {
      const { calls, deps } = fakeHc();
      const { exitCode } = await captureLogs(async () => { await watchCmd(deps).parseAsync(["node", "rig", "chatroom", "watch", "no-such-rig", "--terminal"]); });
      expect(calls).toEqual([]);
      expect(exitCode).toBe(1);
    });

    it("a rig name with shell metacharacters stays one argv element and gets a valid hc name", async () => {
      const odd = "my rig; $(touch x) 'q'";
      const oddServer = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: "rig-odd", name: odd, nodeCount: 1 }]));
      });
      const oddPort = await new Promise<number>((resolve) => oddServer.listen(0, "127.0.0.1", () => { resolve((oddServer.address() as { port: number }).port); }));
      const { calls, deps } = fakeHc();
      await captureLogs(async () => { await watchCmd(deps, oddPort).parseAsync(["node", "rig", "chatroom", "watch", odd, "--terminal"]); });
      oddServer.close();
      const [firstCall] = calls;
      if (!firstCall) throw new Error("Expected hc run call");
      expect(firstCall.at(-1)).toBe(odd);
      expect(firstCall).toContain(`openrig.chatroom=${odd}`);
      const name = firstCall[firstCall.indexOf("--name") + 1];
      expect(name).toMatch(/^[a-z0-9_.-]{1,32}$/);
    });

    it("name_taken reads as a watch already running, exit 1", async () => {
      const { deps } = fakeHc({ status: 1, stdout: "", stderr: JSON.stringify({ error: { kind: "name_taken", message: "a live terminal is already named x" } }) });
      const { logs, exitCode } = await captureLogs(async () => { await watchCmd(deps).parseAsync(["node", "rig", "chatroom", "watch", "my-rig", "--terminal"]); });
      expect(logs.join("\n")).toContain(`already running in terminal '${MY_RIG_TERMINAL}'`);
      expect(logs.join("\n")).not.toContain("Started");
      expect(exitCode).toBe(1);
    });

    it("another hc refusal reports hc's own message, exit 1", async () => {
      const { deps } = fakeHc({ status: 1, stdout: JSON.stringify({ error: { kind: "spawn_failed", message: "cannot start x" } }) });
      const { logs, exitCode } = await captureLogs(async () => { await watchCmd(deps).parseAsync(["node", "rig", "chatroom", "watch", "my-rig", "--terminal"]); });
      expect(logs.join("\n")).toContain("cannot start x");
      expect(logs.join("\n")).not.toContain("already running");
      expect(exitCode).toBe(1);
    });

    it("hc missing from PATH reports that, exit 1", async () => {
      const { deps } = fakeHc({ status: null, spawnError: "spawn hc ENOENT" });
      const { logs, exitCode } = await captureLogs(async () => { await watchCmd(deps).parseAsync(["node", "rig", "chatroom", "watch", "my-rig", "--terminal"]); });
      expect(logs.join("\n")).toContain("Failed to start hc: spawn hc ENOENT");
      expect(exitCode).toBe(1);
    });

    it("a daemon URL that carries credentials is not put in argv", async () => {
      const { calls, deps } = fakeHc();
      const prog = new Command();
      prog.exitOverride();
      const base = runningDeps(port);
      prog.addCommand(chatroomCommand({ ...base, clientFactory: (url) => {
        // fetch refuses a URL with credentials, so requests go through the plain client and only the reported base carries them.
        const plain = new DaemonClient(url);
        return new Proxy(plain, {
          get: (target, prop) => {
            if (prop === "baseUrl") return `http://user:secret@127.0.0.1:${String(port)}`;
            const value: unknown = Reflect.get(target, prop, target);
            return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
          },
        });
      } }, deps));
      await captureLogs(async () => { await prog.parseAsync(["node", "rig", "chatroom", "watch", "my-rig", "--terminal"]); });
      expect(calls.length).toBe(1);
      expect(JSON.stringify(calls)).not.toContain("secret");
      expect(JSON.stringify(calls)).not.toContain("OPENRIG_URL");
    });
  });

  it("chatroom history --sender filters messages", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "chatroom", "history", "my-rig", "--sender", "alice"]);
    });

    const output = logs.join("\n");
    expect(output).toContain("alice");
    expect(output).not.toContain("bob");
  });

  it("chatroom history --since forwards since param to API", async () => {
    capturedUrls.length = 0;
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "chatroom", "history", "my-rig", "--since", "2026-04-01T00:00:00Z"]);
    });

    const historyUrl = capturedUrls.find(u => u.includes("/chat/history"));
    expect(historyUrl).toContain("since=");
    expect(historyUrl).toContain("2026-04-01");
  });

  it("chatroom history --after forwards after param to API", async () => {
    capturedUrls.length = 0;
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "chatroom", "history", "my-rig", "--after", "msg-cursor-123"]);
    });

    const historyUrl = capturedUrls.find(u => u.includes("/chat/history"));
    expect(historyUrl).toContain("after=msg-cursor-123");
  });

  it("chatroom history --sender --json returns filtered JSON", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "chatroom", "history", "my-rig", "--sender", "alice", "--json"]);
    });

    const parsed = JSON.parse(logs.join("")) as { sender: string }[];
    expect(parsed).toHaveLength(1);
    const [first] = parsed;
    if (!first) throw new Error("Expected filtered history message");
    expect(first.sender).toBe("alice");
  });

  it.each([
    ["history", [], 404, { error: "Rig removed" }],
    ["history", ["--json"], 500, { error: "History unavailable" }],
    ["wait", ["--timeout", "0.05"], 404, { error: "Rig removed" }],
    ["wait", ["--timeout", "0.05", "--json"], 500, { error: "History unavailable" }],
    ["history", [], 503, {}],
    ["wait", ["--timeout", "0.05"], 503, {}],
    ["wait", ["--timeout", "0.05"], 503, null],
  ] as const)("chatroom %s reports an HTTP error (%s, %s)", async (command, options, status, body) => {
    historyFailure = { status, body };
    capturedUrls.length = 0;
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "chatroom", command, "my-rig", ...options]);
    });

    expect(exitCode).toBe(1);
    const isJson = options.some((option) => option === "--json");
    if (command === "history" && isJson) {
      expect(JSON.parse(logs.join(""))).toEqual(body);
    } else {
      expect(logs.join("\n")).toContain(body && "error" in body ? body.error : `Failed (HTTP ${String(status)})`);
    }
    expect(logs.join("\n")).not.toContain("No messages.");
    expect(logs.join("\n")).not.toContain("Timed out");
    expect(capturedUrls.filter((url) => url.includes("/chat/history"))).toHaveLength(1);
  });

  it("chatroom wait with explicit --after returns new messages immediately", async () => {
    // --after "000" is before existing messages, so they satisfy the wait
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "chatroom", "wait", "my-rig", "--after", "000", "--timeout", "2"]);
    });

    const output = logs.join("\n");
    expect(output).toContain("[alice]");
    expect(output).toContain("hello");
  });

  it.each(["headers", "body"] as const)("chatroom wait cancels late %s instead of printing a message after its deadline", async (stage) => {
    historyDelayMs = 600;
    historyDelayStage = stage;
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync([
      "node", "rig", "chatroom", "wait", "my-rig", "--after", "000", "--timeout", "0.2",
    ]));
    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("Timed out after 0.2 seconds");
    expect(logs.join("\n")).not.toContain("[alice] hello");
    await expect.poll(() => canceledHistoryResponses).toBe(1);
  });

  it.each(["30s", "30", "0.5", "0.5s", "1.5s", "1e2", "0x10"])("chatroom wait accepts timeout form %s", async (timeout) => {
    capturedUrls.length = 0;
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync([
      "node", "rig", "chatroom", "wait", "my-rig", "--after", "000", "--timeout", timeout,
    ]));
    expect(exitCode).toBeUndefined();
    expect(logs.join("\n")).toContain("[alice] hello");
    expect(capturedUrls.filter(url => url.includes("/chat/history"))).toHaveLength(1);
  });

  it.each(["0.05", "0.05s"])("chatroom wait preserves the fractional deadline for %s", async (timeout) => {
    // Isolate the deadline from HTTP latency and real timers, which can wake early.
    vi.useFakeTimers();
    const get = vi.spyOn(DaemonClient.prototype, "get")
      .mockResolvedValueOnce({ status: 200, data: rigSummary })
      .mockResolvedValue({ status: 200, data: [] });
    const error = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      const settled = vi.fn();
      const wait = makeCmd().parseAsync([
        "node", "rig", "chatroom", "wait", "my-rig", "--after", "ZZZ", "--timeout", timeout,
      ]).then(settled);

      await vi.advanceTimersByTimeAsync(49);
      const secondCall = get.mock.calls[1];
      if (!secondCall) throw new Error("Expected second DaemonClient.get call");
      expect(secondCall[0]).toBe("/api/rigs/rig-1/chat/history?after=ZZZ");
      expect(secondCall[1]?.signal).toBeInstanceOf(AbortSignal);
      expect(settled).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledOnce();
      await wait;
      expect(process.exitCode).toBe(1);
      expect(error).toHaveBeenCalledWith(`Timed out after ${timeout} seconds — no new messages matching filters.`);
      expect(get).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      get.mockRestore();
      error.mockRestore();
      process.exitCode = previousExitCode;
    }
  });

  describe("chatroom wait across a slow or restarting daemon", () => {
    // Polls are mocked and timers faked, so the 3 s cadence and the deadline are exact.
    async function waitWithPolls(timeout: string, poll: () => Promise<DaemonResponse<unknown>>, advanceMs: number) {
      vi.useFakeTimers();
      const get = vi.spyOn(DaemonClient.prototype, "get")
        .mockResolvedValueOnce({ status: 200, data: rigSummary })
        .mockImplementation(poll);
      try {
        const run = captureLogs(() => makeCmd().parseAsync([
          "node", "rig", "chatroom", "wait", "my-rig", "--after", "000", "--timeout", timeout,
        ]));
        await vi.advanceTimersByTimeAsync(advanceMs);
        const { logs, exitCode } = await run;
        return { output: logs.join("\n"), exitCode, polls: get.mock.calls.length - 1 };
      } finally {
        vi.useRealTimers();
        get.mockRestore();
      }
    }

    it("retries a timed-out poll and returns what the next poll finds", async () => {
      const results: (() => Promise<DaemonResponse<unknown>>)[] = [
        () => Promise.reject(new DaemonTimeoutError("The OpenRig daemon did not respond in time")),
        () => Promise.resolve({ status: 200, data: [chatMessages[0]] }),
      ];
      const { output, exitCode, polls } = await waitWithPolls("3600", () => {
        const next = results.shift();
        if (!next) throw new Error("Unexpected extra poll");
        return next();
      }, 3000);
      expect(polls).toBe(2);
      expect(output).toContain("A poll failed (The OpenRig daemon did not respond in time); retrying until the --timeout deadline.");
      expect(output).toContain("[alice] hello");
      expect(output).not.toContain("Timed out");
      expect(exitCode).toBeUndefined();
    });

    it("keeps retrying timed-out, refused and dropped polls every 3 s until the deadline, and says the last one failed", async () => {
      const failures = [
        new DaemonTimeoutError("slow"),
        new DaemonConnectionError("refused", "ECONNREFUSED"),
        new DaemonConnectionError("reset", "ECONNRESET"),
        new DaemonConnectionError("dropped", "UND_ERR_SOCKET"),
      ];
      let i = 0;
      const { output, exitCode, polls } = await waitWithPolls("10", () => {
        const failure = failures[i++ % failures.length];
        if (!failure) throw new Error("Expected failure fixture");
        return Promise.reject(failure);
      }, 10_000);
      expect(polls).toBe(4); // at 0, 3, 6 and 9 s; the deadline ends the last sleep at 10 s
      expect(output.match(/A poll failed/g)).toHaveLength(1);
      expect(output).toContain("Timed out after 10 seconds — no new messages matching filters.");
      expect(output).toContain("The last poll failed (dropped), so new messages may have arrived without being seen.");
      expect(exitCode).toBe(1);
    });

    it("ends at the deadline without the failure note once a later poll succeeds", async () => {
      let first = true;
      const { output, exitCode, polls } = await waitWithPolls("7", () => {
        if (first) { first = false; return Promise.reject(new DaemonTimeoutError("slow")); }
        return Promise.resolve({ status: 200, data: [] });
      }, 7000);
      expect(polls).toBe(3);
      expect(output).toContain("Timed out after 7 seconds — no new messages matching filters.");
      expect(output).not.toContain("The last poll failed");
      expect(exitCode).toBe(1);
    });

    it.each([
      ["a connection this machine blocked", new DaemonConnectionError("Cannot connect to the OpenRig daemon (EPERM)", "EPERM")],
      ["a connection error with no cause code", new DaemonConnectionError("Cannot connect to the OpenRig daemon")],
      ["an unreadable response", new DaemonResponseError(200, "<html>")],
      ["an unexpected error", new Error("boom")],
    ])("ends at once on %s instead of retrying it", async (_label, failure) => {
      const get = vi.spyOn(DaemonClient.prototype, "get")
        .mockResolvedValueOnce({ status: 200, data: rigSummary })
        .mockRejectedValue(failure);
      const error = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
      try {
        await expect(makeCmd().parseAsync([
          "node", "rig", "chatroom", "wait", "my-rig", "--after", "000", "--timeout", "3600",
        ])).rejects.toBe(failure);
        expect(get).toHaveBeenCalledTimes(2);
        expect(error).not.toHaveBeenCalledWith(expect.stringContaining("A poll failed"));
      } finally {
        get.mockRestore();
        error.mockRestore();
      }
    });

    it("retries a poll whose connection the daemon dropped", { timeout: 15000 }, async () => {
      historyDrops = 1;
      capturedUrls.length = 0;
      const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync([
        "node", "rig", "chatroom", "wait", "my-rig", "--after", "000", "--timeout", "10",
      ]));
      expect(logs.join("\n")).toMatch(/A poll failed \(Cannot connect to the OpenRig daemon .*\); retrying until the --timeout deadline\./);
      expect(logs.join("\n")).toContain("[alice] hello");
      expect(exitCode).toBeUndefined();
      expect(capturedUrls.filter((url) => url.includes("/chat/history"))).toHaveLength(2);
    });
  });

  it.each(["abc", "NaN", "Infinity", "-Infinity", "", " ", "-1", "-1s", "1e309", "1e309s"])("chatroom wait rejects invalid timeout %s before requests", async (timeout) => {
    capturedUrls.length = 0;
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync([
      "node", "rig", "chatroom", "wait", "my-rig", "--timeout", timeout,
    ]));
    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("--timeout must be a non-negative number of seconds");
    expect(capturedUrls).toEqual([]);
  });

  it("chatroom wait without --after does not return existing room traffic", async () => {
    // No --after: bootstrap ULID is generated at wait-start time (> all existing fixture IDs).
    // Since no new messages arrive after that, wait should timeout.
    const { exitCode, logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "chatroom", "wait", "my-rig", "--timeout", "1"]);
    });

    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("Timed out");
  });

  it("chatroom wait detects a newly arriving post-start message", { timeout: 15000 }, async () => {
    // Clear dynamic messages and inject one after a delay
    dynamicMessages.length = 0;
    // Inject a new message after 1s (will appear on second poll)
    const injectionTimer = setTimeout(() => {
      dynamicMessages.push({
        id: ulid(),
        rigId: "rig-1",
        sender: "new-peer",
        kind: "message",
        body: "post-start arrival",
        topic: null,
        createdAt: new Date().toISOString(),
      });
    }, 1000);

    try {
      const { logs } = await captureLogs(async () => {
        // No --after: ULID baseline generated at start, existing messages filtered out.
        // The dynamically injected message has a very high ULID, so it will be > baseline.
        await makeCmd().parseAsync(["node", "rig", "chatroom", "wait", "my-rig", "--timeout", "10"]);
      });

      const output = logs.join("\n");
      expect(output).toContain("[new-peer]");
      expect(output).toContain("post-start arrival");
    } finally {
      clearTimeout(injectionTimer);
      dynamicMessages.length = 0;
    }
  });

  it("chatroom wait times out with exit 1 when no new messages match filter", async () => {
    const { exitCode, logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "chatroom", "wait", "my-rig", "--after", "zzzzzzzzzzzzzzzzzzzzzzzzz", "--timeout", "1"]);
    });

    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("Timed out");
  });

  it("chatroom wait rejects a non-numeric --timeout instead of polling the daemon without pause", { timeout: 5000 }, async () => {
    // parseInt("abc") is NaN: it never satisfied either timeout check and made the
    // poll sleep ~1ms, so the wait spun against the daemon forever.
    capturedUrls.length = 0;
    const { exitCode, logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "chatroom", "wait", "my-rig", "--timeout", "abc"]);
    });

    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("--timeout must be a non-negative number of seconds; got 'abc'");
    expect(capturedUrls.some((u) => u.includes("/chat/history"))).toBe(false);
  });

  it("chatroom wait --json returns messages as JSON", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "chatroom", "wait", "my-rig", "--after", "000", "--timeout", "2", "--json"]);
    });

    const parsed = JSON.parse(logs.join("")) as unknown[];
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBeGreaterThan(0);
  });

  it("chatroom clear prints deleted count", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "chatroom", "clear", "my-rig"]);
    });

    const output = logs.join("\n");
    expect(output).toContain("Cleared 2 messages from my-rig chatroom.");
  });
});
