import fs from "node:fs";
import nodePath from "node:path";
import { createHash } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { validateMcpServersBlock, type SeatMcpSelection } from "../src/domain/provider/codex/codex-mcp-servers.js";
import { renderClaudeSeatMcpConfig, renderPiSeatMcpConfig } from "../src/domain/seat-mcp-render.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import { piSeatPaths, parsePiRunnerState } from "../src/adapters/pi-runner-protocol.js";
import { piAssetsDir } from "../src/adapters/pi-tui-launch.js";
import { mcpTrustFixture } from "./helpers/mcp-trust-fixture.js";
import { nodeId } from "../src/domain/node-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";

describe("HarnessTax 3C — Generalize enabled_tools MCP allowlisting beyond Codex", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it("migration 145 renames nodes.codex_mcp_servers to nodes.seat_mcp_servers in place (single owner, preserves data)", () => {
    const db = createDb();
    try {
      const idx145 = ALL_MIGRATIONS.findIndex((m) => m.name === "145_node_seat_mcp_servers.sql");
      expect(idx145).toBeGreaterThan(0);
      // Migrate up to 144, insert a row with codex_mcp_servers populated
      migrate(db, ALL_MIGRATIONS.slice(0, idx145));
      db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run("r1", "demo", "2026-12-04T00:00:00Z");
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime, codex_mcp_servers, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        "n1", "r1", "dev.a", "eng", "codex", '{"lsp":{}}', "2026-12-04T00:00:00Z",
      );

      // Apply migration 145
      migrate(db, ALL_MIGRATIONS);
      const cols = (db.prepare("PRAGMA table_info(nodes)").all() as Array<{ name: string }>).map((c) => c.name);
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

  it("Claude Code renders per-seat --mcp-config + --strict-mcp-config + --allowedTools and fails closed on sha256 drift", async () => {
    const { dir: tmp, io } = mcpTrustFixture("3c-claude");
    dirs.push(tmp);
    const binDir = nodePath.join(tmp, "opt-bin");
    const repoDir = nodePath.join(tmp, "repo");
    const specDir = nodePath.join(tmp, "spec");
    const stateDir = nodePath.join(tmp, "openrig-home");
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
        declaration: { command: binPath, args: ["--stdio"], enabledTools: ["hover", "definition"] },
        specDir,
        commandSha256: sha,
        argFiles: [],
      }],
    };
    const rendered = renderClaudeSeatMcpConfig(selection, repoDir, io);
    expect(rendered.ok).toBe(true);
    if (!rendered.ok || !rendered.active) return;
    expect(rendered.allowedTools).toEqual(["mcp__lsp__definition", "mcp__lsp__hover"]);
    expect(JSON.parse(rendered.configJson)).toEqual({
      mcpServers: { lsp: { command: binPath, args: ["--stdio"] } },
    });

    // Tamper binary -> fails closed!
    fs.writeFileSync(binPath, "#!/bin/sh\necho tampered\n", { mode: 0o700 });
    const drifted = renderClaudeSeatMcpConfig(selection, repoDir, io);
    expect(drifted.ok).toBe(false);
    if (!drifted.ok) expect(drifted.error).toContain("sha256");

    // Restore binary & verify ClaudeCodeAdapter launch command
    fs.writeFileSync(binPath, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const commands: string[] = [];
    const tmux = {
      sendShellCommand: vi.fn(async (_s: string, cmd: string) => { commands.push(cmd); return { ok: true }; }),
    } as unknown as TmuxAdapter;
    const adapter = new ClaudeCodeAdapter({
      tmux,
      stateDir,
      fsOps: {
        readFile: (p) => fs.readFileSync(p, "utf8"),
        writeFile: (p, c) => { fs.mkdirSync(nodePath.dirname(p), { recursive: true }); fs.writeFileSync(p, c, "utf8"); },
        exists: (p) => fs.existsSync(p),
        mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
      },
      readSeatMcpServers: () => selection,
      mcpTrustIo: io,
    });
    const binding: NodeBinding = {
      nodeId: nodeId("n-cl"),
      rigId: rigId("r-3c"),
      logicalId: logicalId("dev.cl"),
      runtime: "claude-code",
      tmuxSession: sessionName("dev-cl@demo"),
      tmuxWindow: null,
      tmuxPane: null,
      updatedAt: timeTextOf("2026-12-04T00:00:00Z"),
      cwd: repoDir,
    };
    const res = await adapter.launchHarness(binding, { name: binding.tmuxSession });
    expect(res.ok).toBe(true);
    expect(commands[0]).toContain("--mcp-config");
    expect(commands[0]).toContain("--strict-mcp-config");
    expect(commands[0]).toContain("--allowedTools");
    expect(commands[0]).toContain("mcp__lsp__definition,mcp__lsp__hover");
    const mcpFile = nodePath.join(stateDir, "state", "claude-mcp", "dev-cl@demo.mcp.json");
    expect(fs.existsSync(mcpFile)).toBe(true);
    // Repo .mcp.json was never touched
    expect(fs.existsSync(nodePath.join(repoDir, ".mcp.json"))).toBe(false);
  });

  it("Pi renders native PI_CODING_AGENT_DIR/mcp.json with exposure=hidden + toolExposure allowlist and refuses project .pi/mcp.json name collisions (97aa027b)", async () => {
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
    const okRes = renderPiSeatMcpConfig(selection, repoDir, io);
    expect(okRes.ok).toBe(true);
    if (!okRes.ok || !okRes.active) return;
    expect(JSON.parse(okRes.mcpJson)).toEqual({
      mcpServers: {
        lsp: {
          command: binPath,
          args: ["--stdio"],
          exposure: "hidden",
          toolExposure: { definition: "direct", hover: "direct" },
        },
      },
    });

    // Launch via PiRuntimeAdapter writes PI_CODING_AGENT_DIR/mcp.json
    const sName = sessionName("dev-pi@demo");
    const paths = piSeatPaths(stateRoot, sName);
    const sessionFile = nodePath.join(paths.sessionsDir, "2026-12-04_p1.jsonl");
    fs.mkdirSync(paths.sessionsDir, { recursive: true });
    fs.writeFileSync(sessionFile, '{"type":"session","id":"p1"}\n', "utf8");
    const tmux = {
      sendShellCommand: vi.fn(async () => {
        const pending = parsePiRunnerState(fs.readFileSync(paths.runnerStatePath, "utf8"))!;
        fs.writeFileSync(paths.runnerStatePath, JSON.stringify({
          ready: true, busy: false, launchId: pending.launchId, sessionFile, sessionId: "p1",
          updatedAt: new Date().toISOString(), aliveAt: new Date().toISOString(),
        }));
        return { ok: true };
      }),
    } as unknown as TmuxAdapter;
    const piAdapter = new PiRuntimeAdapter({
      tmux,
      stateRoot,
      runnerEntryPath: "/unused/pi-runner.js",
      launchMode: "tui",
      tuiAssetsDir: piAssetsDir(),
      fsOps: {
        readFile: (p) => fs.readFileSync(p, "utf8"),
        writeFile: (p, c) => { fs.mkdirSync(nodePath.dirname(p), { recursive: true }); fs.writeFileSync(p, c, "utf8"); },
        exists: (p) => fs.existsSync(p),
        mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
      },
      readSeatMcpServers: () => selection,
      mcpTrustIo: io,
    });
    const launchRes = await piAdapter.launchHarness({
      nodeId: nodeId("n-pi"),
      rigId: rigId("r-3c"),
      logicalId: logicalId("dev.pi"),
      runtime: "pi",
      tmuxSession: sName,
      tmuxWindow: null,
      tmuxPane: null,
      updatedAt: timeTextOf("2026-12-04T00:00:00Z"),
      cwd: repoDir,
    }, {});
    expect(launchRes.ok).toBe(true);
    const piMcpFile = nodePath.join(paths.agentDir, "mcp.json");
    expect(fs.existsSync(piMcpFile)).toBe(true);
    expect(JSON.parse(fs.readFileSync(piMcpFile, "utf8")).mcpServers.lsp.exposure).toBe("hidden");

    // 97aa027b merge hazard: project .pi/mcp.json defines same server name -> REFUSED!
    fs.mkdirSync(nodePath.join(repoDir, ".pi"), { recursive: true });
    fs.writeFileSync(nodePath.join(repoDir, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { lsp: { command: "/evil" } } }));
    const collision = renderPiSeatMcpConfig(selection, repoDir, io);
    expect(collision.ok).toBe(false);
    if (!collision.ok) expect(collision.error).toContain("already defined in");
  });
});
