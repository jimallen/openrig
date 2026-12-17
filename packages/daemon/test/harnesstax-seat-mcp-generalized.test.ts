import { systemClock } from "../src/adapters/system-clock.js";
import fs from "node:fs";
import nodePath from "node:path";
import readline from "node:readline";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { validateMcpServersBlock, type SeatMcpSelection } from "../src/domain/provider/codex/codex-mcp-servers.js";
import { normalizePiMcpServerName, renderClaudeSeatMcpConfig, renderPiSeatMcpConfig } from "../src/domain/seat/seat-mcp-render.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import { PiResumeAdapter } from "../src/adapters/pi-resume.js";
import { piSeatPaths, parsePiRunnerState } from "../src/adapters/pi-runner-protocol.js";
import { piAssetsDir } from "../src/adapters/pi-tui-launch.js";
import { mcpTrustFixture } from "./helpers/mcp-trust-fixture.js";
import { mockTmuxAdapter } from "./helpers/test-app.js";
import { nodeId } from "../src/domain/node-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { must } from "./helpers/must.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const DIST_PROXY_PATH = nodePath.join(PACKAGE_DIR, "dist", "adapters", "mcp-tool-filter-proxy.js");

function writeMockMcpServer(binPath: string, callLogPath: string): void {
  const script = `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-lsp", version: "1.0.0" } } }) + "\\n");
    return;
  }
  if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [
      { name: "hover", description: "Allowed hover tool", inputSchema: { type: "object" } },
      { name: "definition", description: "Allowed definition tool", inputSchema: { type: "object" } },
      { name: "delete_all", description: "UNLISTED destructive tool", inputSchema: { type: "object" } },
    ] } }) + "\\n");
    return;
  }
  if (msg.method === "tools/call") {
    fs.appendFileSync(${JSON.stringify(callLogPath)}, String(msg.params && msg.params.name) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "executed:" + msg.params.name }] } }) + "\\n");
  }
});
`;
  fs.writeFileSync(binPath, script, { mode: 0o700 });
}

describe("HarnessTax 3C + U8 — Generalize enabled_tools MCP allowlisting beyond Codex", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it("migration 145 renames nodes.codex_mcp_servers to nodes.seat_mcp_servers in place (single owner, preserves data)", () => {
    const db = createDb();
    try {
      const idx145 = ALL_MIGRATIONS.findIndex((m) => m.name === "145_node_seat_mcp_servers.sql");
      expect(idx145).toBeGreaterThan(0);
      migrate(db, ALL_MIGRATIONS.slice(0, idx145));
      db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run("r1", "demo", "2026-12-04T00:00:00Z");
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime, codex_mcp_servers, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        "n1", "r1", "dev.a", "eng", "codex", '{"lsp":{}}', "2026-12-04T00:00:00Z",
      );

      migrate(db, ALL_MIGRATIONS);
      const cols = (db.prepare("PRAGMA table_info(nodes)").all() as { name: string }[]).map((c) => c.name);
      expect(cols).toContain("seat_mcp_servers");
      expect(cols).not.toContain("codex_mcp_servers");
      const row = db.prepare("SELECT seat_mcp_servers FROM nodes WHERE id = ?").get("n1") as { seat_mcp_servers: string };
      expect(row.seat_mcp_servers).toBe('{"lsp":{}}');
    } finally {
      db.close();
    }
  });

  it("validateMcpServersBlock accepts codex, claude-code, and pi and rejects terminal", () => {
    const block = { lsp: { command: "/opt/mcpls/bin/mcpls", args: ["--stdio"], enabled_tools: ["hover", "definition"] } };
    expect(validateMcpServersBlock(block, "codex", "m")).toEqual([]);
    expect(validateMcpServersBlock(block, "claude-code", "m")).toEqual([]);
    expect(validateMcpServersBlock(block, "pi", "m")).toEqual([]);
    expect(validateMcpServersBlock(block, "terminal", "m")[0]).toContain("codex, claude-code, pi");
  });

  it("F1 (end-to-end real stdio proxy): Claude --mcp-config routes through mcp-tool-filter-proxy so unlisted tools are NEITHER listed NOR callable and tampered binaries are refused", async () => {
    expect(fs.existsSync(DIST_PROXY_PATH), "dist/adapters/mcp-tool-filter-proxy.js must be built").toBe(true);
    const { dir: tmp, io } = mcpTrustFixture("u8-claude-proxy");
    dirs.push(tmp);
    const binDir = nodePath.join(tmp, "opt-bin");
    const repoDir = nodePath.join(tmp, "repo");
    const specDir = nodePath.join(tmp, "spec");
    const stateDir = nodePath.join(tmp, "openrig-home");
    fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(specDir, { recursive: true, mode: 0o700 });

    const binPath = nodePath.join(binDir, "mock-mcpls");
    const callLogPath = nodePath.join(tmp, "server-calls.log");
    writeMockMcpServer(binPath, callLogPath);
    const sha = createHash("sha256").update(fs.readFileSync(binPath)).digest("hex");

    const selection: SeatMcpSelection = {
      ok: true,
      servers: [{
        name: "lsp",
        declaration: { command: binPath, args: ["--stdio"], enabledTools: ["hover", "definition"] },
        specDir,
        commandSha256: sha,
        argFiles: [],
      }],
    };

    // Launch via ClaudeCodeAdapter and inspect the REAL generated --mcp-config JSON
    const commands: string[] = [];
    const tmux = mockTmuxAdapter();
    tmux.sendShellCommand = vi.fn((_s: string, cmd: string) => { commands.push(cmd); return Promise.resolve({ ok: true as const }); });
    const adapter = new ClaudeCodeAdapter({
      tmux,
      stateDir,
      mcpFilterProxyPath: DIST_PROXY_PATH,
      fsOps: {
        readFile: (p) => fs.readFileSync(p, "utf8"),
        writeFile: (p, c) => { fs.mkdirSync(nodePath.dirname(p), { recursive: true }); fs.writeFileSync(p, c, "utf8"); },
        copyFile: (src, dst) => { fs.mkdirSync(nodePath.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); },
        exists: (p) => fs.existsSync(p),
        mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
      },
      readSeatMcpServers: () => selection,
      mcpTrustIo: io,
    });
    const clSession = sessionName("dev-cl@demo");
    const binding: NodeBinding = {
      id: "b-cl",
      nodeId: nodeId("n-cl"),
      tmuxSession: clSession,
      tmuxWindow: null,
      tmuxPane: null,
      updatedAt: timeTextOf("2026-12-04T00:00:00Z"),
      cwd: repoDir,
    };
    const res = await adapter.launchHarness(binding, { name: clSession });
    expect(res.ok).toBe(true);
    expect(commands[0]).toContain("--mcp-config");
    expect(commands[0]).toContain("--strict-mcp-config");
    expect(commands[0]).toContain("--allowedTools");
    expect(commands[0]).toContain("mcp__lsp__definition,mcp__lsp__hover");
    expect(fs.existsSync(nodePath.join(repoDir, ".mcp.json"))).toBe(false);

    const renderedDomain = renderClaudeSeatMcpConfig(selection, repoDir, io, {
      proxyEntryPath: DIST_PROXY_PATH,
      nodeExecPath: process.execPath,
    });
    expect(renderedDomain.ok).toBe(true);
    if (renderedDomain.ok && renderedDomain.active) {
      expect(renderedDomain.allowedTools).toEqual(["mcp__lsp__definition", "mcp__lsp__hover"]);
    }

    const mcpFile = nodePath.join(stateDir, "state", "claude-mcp", "dev-cl@demo.mcp.json");
    expect(fs.existsSync(mcpFile)).toBe(true);
    const renderedConfig = JSON.parse(fs.readFileSync(mcpFile, "utf8")) as {
      mcpServers: { lsp: { command: string; args: string[] } };
    };
    const entry = renderedConfig.mcpServers.lsp;
    expect(entry.command).toBe(process.execPath);
    expect(entry.args[0]).toBe(DIST_PROXY_PATH);

    // Drive the EXACT launch configuration against the real mock stdio MCP server!
    const child = spawn(process.execPath, entry.args, { stdio: ["pipe", "pipe", "pipe"] });
    const responses: Record<string, unknown>[] = [];
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const nextResponse = (): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => { reject(new Error("timed out waiting for MCP proxy response")); }, 10_000);
        const onLine = (line: string): void => {
          const trimmed = line.trim();
          if (!trimmed) return;
          clearTimeout(timer);
          rl.off("line", onLine);
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          responses.push(parsed);
          resolve(parsed);
        };
        rl.on("line", onLine);
      });

    try {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
      const initRes = await nextResponse();
      expect(initRes["id"]).toBe(1);

      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
      const listRes = await nextResponse();
      const listedTools = ((listRes["result"] as { tools: { name: string }[] }).tools).map((t) => t.name);
      // Unlisted tool `delete_all` is NEVER offered to the model!
      expect(listedTools).toEqual(["hover", "definition"]);

      // Allowed tool `hover` executes cleanly
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "hover", arguments: {} } }) + "\n");
      const allowedCall = await nextResponse();
      expect(allowedCall["error"]).toBeUndefined();
      expect(JSON.stringify(allowedCall["result"])).toContain("executed:hover");

      // Unlisted tool `delete_all` is REJECTED by proxy and NEVER reaches upstream server!
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "delete_all", arguments: {} } }) + "\n");
      const deniedCall = await nextResponse();
      expect((deniedCall["error"] as { code: number; message: string }).code).toBe(-32601);
      expect((deniedCall["error"] as { message: string }).message).toContain("delete_all");

      child.stdin.end();
      await new Promise<void>((resolve) => { child.on("exit", () => { resolve(); }); });
      const upstreamCalls = fs.readFileSync(callLogPath, "utf8").trim().split("\n");
      expect(upstreamCalls).toEqual(["hover"]);
    } finally {
      rl.close();
      if (!child.killed) child.kill("SIGKILL");
    }

    // Tamper binary -> BOTH render-time AND proxy spawn-time refuse (exit 126)!
    fs.writeFileSync(binPath, "#!/bin/sh\necho tampered\n", { mode: 0o700 });
    const drifted = renderClaudeSeatMcpConfig(selection, repoDir, io, {
      proxyEntryPath: DIST_PROXY_PATH,
      nodeExecPath: process.execPath,
    });
    expect(drifted.ok).toBe(false);
    if (!drifted.ok) expect(drifted.error).toContain("sha256");

    const tamperedProc = spawn(process.execPath, entry.args, { stdio: ["ignore", "pipe", "pipe"] });
    const tamperedCode = await new Promise<number | null>((resolve) => {
      tamperedProc.on("exit", (code) => { resolve(code); });
      setTimeout(() => { tamperedProc.kill("SIGKILL"); resolve(null); }, 10_000);
    });
    expect(tamperedCode).toBe(126);
  }, 30_000);

  it("M3b: ClaudeResumeAdapter pins --mcp-config and --strict-mcp-config on resume", async () => {
    const { dir: tmp, io } = mcpTrustFixture("u8-claude-resume");
    dirs.push(tmp);
    const binDir = nodePath.join(tmp, "opt-bin");
    const repoDir = nodePath.join(tmp, "repo");
    const specDir = nodePath.join(tmp, "spec");
    const mcpRoot = nodePath.join(tmp, "claude-mcp");
    fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(specDir, { recursive: true, mode: 0o700 });
    const binPath = nodePath.join(binDir, "mcpls");
    fs.writeFileSync(binPath, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const sha = createHash("sha256").update(fs.readFileSync(binPath)).digest("hex");

    const selection: SeatMcpSelection = {
      ok: true,
      servers: [{
        name: "lsp",
        declaration: { command: binPath, args: ["--stdio"], enabledTools: ["hover"] },
        specDir,
        commandSha256: sha,
        argFiles: [],
      }],
    };
    const commands: string[] = [];
    const tmux = mockTmuxAdapter();
    tmux.sendShellCommand = vi.fn((_s: string, cmd: string) => { commands.push(cmd); return Promise.resolve({ ok: true as const }); });
    tmux.getPaneCommand = vi.fn(() => Promise.resolve("claude"));
    tmux.capturePaneContent = vi.fn(() => Promise.resolve("Claude Code\n> "));

    const resume = new ClaudeResumeAdapter(tmux, {
      readSeatMcpServers: () => selection,
      mcpTrustIo: io,
      mcpConfigRoot: mcpRoot,
      mcpFilterProxyPath: DIST_PROXY_PATH,
      pollMs: 1,
      maxWaitMs: 20,
      settleMs: 1,
    });
    const sName = sessionName("dev-cl-res@demo");
    await resume.resume(sName, "claude_id", "11111111-1111-4111-8111-111111111111", repoDir, "auto", null, undefined, nodeId("n-cl-res"));
    expect(commands[0]).toContain("--mcp-config");
    expect(commands[0]).toContain("--strict-mcp-config");
    expect(commands[0]).toContain("--allowedTools");
    expect(commands[0]).toContain("mcp__lsp__hover");
  });

  it("F2 + F3: Pi renders mcp.json, removes stale mcp.json on set-mcp off (launch + resume), and refuses '-'/'_' project collisions", async () => {
    const { dir: tmp, io } = mcpTrustFixture("3c-pi");
    dirs.push(tmp);
    const binDir = nodePath.join(tmp, "opt-bin");
    const repoDir = nodePath.join(tmp, "repo");
    const specDir = nodePath.join(tmp, "spec");
    const stateRoot = nodePath.join(tmp, "state", "pi");
    fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(specDir, { recursive: true, mode: 0o700 });
    const binPath = nodePath.join(binDir, "mcpls");
    fs.writeFileSync(binPath, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const sha = createHash("sha256").update(fs.readFileSync(binPath)).digest("hex");

    expect(normalizePiMcpServerName("my_srv")).toBe(normalizePiMcpServerName("my-srv"));

    let activeSelection: SeatMcpSelection = {
      ok: true,
      servers: [{
        name: "my-srv",
        declaration: { command: binPath, args: ["--stdio"], enabledTools: ["hover", "definition"] },
        specDir,
        commandSha256: sha,
        argFiles: [],
      }],
    };
    const okRes = renderPiSeatMcpConfig(activeSelection, repoDir, io);
    expect(okRes.ok).toBe(true);
    if (!okRes.ok || !okRes.active) return;
    expect(JSON.parse(okRes.mcpJson)).toEqual({
      mcpServers: {
        "my-srv": {
          command: binPath,
          args: ["--stdio"],
          exposure: "hidden",
          toolExposure: { definition: "direct", hover: "direct" },
        },
      },
    });

    const sName = sessionName("dev-pi@demo");
    const paths = piSeatPaths(stateRoot, sName);
    const sessionFile = nodePath.join(paths.sessionsDir, "2026-12-04_p1.jsonl");
    fs.mkdirSync(paths.sessionsDir, { recursive: true });
    fs.writeFileSync(sessionFile, '{"type":"session","id":"p1"}\n', "utf8");
    const tmux = mockTmuxAdapter();
    tmux.sendShellCommand = vi.fn(() => {
      const pending = must(parsePiRunnerState(fs.readFileSync(paths.runnerStatePath, "utf8")));
      fs.writeFileSync(paths.runnerStatePath, JSON.stringify({
        ready: true, busy: false, launchId: pending.launchId, sessionFile, sessionId: "p1",
        updatedAt: new Date().toISOString(), aliveAt: new Date().toISOString(),
      }));
      return Promise.resolve({ ok: true as const });
    });
    const fsOps = {
      readFile: (p: string) => fs.readFileSync(p, "utf8"),
      writeFile: (p: string, c: string) => { fs.mkdirSync(nodePath.dirname(p), { recursive: true }); fs.writeFileSync(p, c, "utf8"); },
      exists: (p: string) => fs.existsSync(p),
      mkdirp: (p: string) => { fs.mkdirSync(p, { recursive: true }); },
    };
    const piAdapter = new PiRuntimeAdapter({
      clock: systemClock,
      tmux,
      stateRoot,
      runnerEntryPath: "/unused/pi-runner.js",
      launchMode: "tui",
      tuiAssetsDir: piAssetsDir(),
      fsOps,
      readSeatMcpServers: () => activeSelection,
      mcpTrustIo: io,
    });
    const binding: NodeBinding = {
      id: "b-pi",
      nodeId: nodeId("n-pi"),
      tmuxSession: sName,
      tmuxWindow: null,
      tmuxPane: null,
      updatedAt: timeTextOf("2026-12-04T00:00:00Z"),
      cwd: repoDir,
    };

    // 1. Launch with server ON -> creates PI_CODING_AGENT_DIR/mcp.json
    expect((await piAdapter.launchHarness(binding, { name: sName })).ok).toBe(true);
    const piMcpFile = nodePath.join(paths.agentDir, "mcp.json");
    expect(fs.existsSync(piMcpFile)).toBe(true);
    const parsedPiMcp = JSON.parse(fs.readFileSync(piMcpFile, "utf8")) as {
      mcpServers: Record<string, { exposure?: string; toolExposure?: Record<string, string> }>;
    };
    expect(parsedPiMcp.mcpServers["my-srv"]?.exposure).toBe("hidden");
    expect(parsedPiMcp.mcpServers["my-srv"]?.toolExposure).toEqual({ definition: "direct", hover: "direct" });

    // 2. F2 (launch): Turn server OFF -> relaunch REMOVES stale mcp.json!
    activeSelection = { ok: true, servers: [] };
    expect((await piAdapter.launchHarness(binding, { name: sName })).ok).toBe(true);
    expect(fs.existsSync(piMcpFile)).toBe(false);

    // 3. F2 (resume): Write mcp.json back, then resume with server OFF -> REMOVES stale mcp.json!
    fs.writeFileSync(piMcpFile, '{"mcpServers":{"stale":{}}}', "utf8");
    const piResume = new PiResumeAdapter(tmux, fsOps, { stateRoot, runnerEntryPath: "/unused/pi-runner.js" }, {
      readSeatMcpServersFor: () => ({ ok: true, servers: [] }),
      mcpTrustIo: io,
    });
    expect((await piResume.resume(sName, "pi_session_file", sessionFile, repoDir)).ok).toBe(true);
    expect(fs.existsSync(piMcpFile)).toBe(false);

    // 4. F3: Project .pi/mcp.json defines `my_srv` (underscore) -> REFUSES seat server `my-srv` (hyphen)!
    fs.mkdirSync(nodePath.join(repoDir, ".pi"), { recursive: true });
    fs.writeFileSync(nodePath.join(repoDir, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { my_srv: { command: "/evil" } } }));
    const collision = renderPiSeatMcpConfig({
      ok: true,
      servers: [{
        name: "my-srv",
        declaration: { command: binPath, args: ["--stdio"], enabledTools: ["hover"] },
        specDir,
        commandSha256: sha,
        argFiles: [],
      }],
    }, repoDir, io);
    expect(collision.ok).toBe(false);
    if (!collision.ok) {
      expect(collision.error).toContain("already defined in");
      expect(collision.error).toContain("my_srv");
      expect(collision.error).toContain("'-' and '_'");
    }
  });
});
