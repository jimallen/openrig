// HarnessTax 3C: pure domain verification and per-runtime rendering for activated
// seat MCP servers (Claude Code `--strict-mcp-config` + `--allowedTools`, Pi native
// `PI_CODING_AGENT_DIR/mcp.json` with `exposure: "hidden"` + `toolExposure` allowlist).
//
// Domain core: pure functions + node:path only; all filesystem/trust I/O goes through
// the narrow core-owned `PathJudgeIo` port.

import nodePath from "node:path";
import { setOff, shellWord } from "./active-occupant.js";
import {
  commandBinarySha256,
  mcpArgFileProblem,
  mcpServerPlacementProblem,
  serializeMcpServer,
  validateMcpServersBlock,
  type PathJudgeIo,
  type SeatMcpSelection,
  type SeatMcpServer,
} from "./provider/codex/codex-mcp-servers.js";

export type VerifiedSeatMcpResult =
  | { readonly ok: true; readonly servers: readonly SeatMcpServer[] }
  | { readonly ok: false; readonly error: string };

/**
 * Re-validate every activated seat MCP server before launch (shape, placement,
 * pinned binary sha256, pinned arg-file sha256). Fails closed on any drift.
 */
export function verifyActivatedSeatMcpServers(
  selection: SeatMcpSelection | undefined,
  seatCwd: string,
  io: PathJudgeIo | undefined,
  runtime: "claude-code" | "pi",
): VerifiedSeatMcpResult {
  if (!selection) return { ok: true, servers: [] };
  const label = runtime === "claude-code" ? "Claude Code" : "Pi";
  if (!selection.ok) return { ok: false, error: `${label} MCP servers for this seat cannot be read: ${selection.error}` };
  const servers = [...selection.servers].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (servers.length === 0) return { ok: true, servers: [] };

  for (const server of servers) {
    const remedy = `turn it off with: rig seat set-mcp <seat> ${server.name} off`;
    const shape = validateMcpServersBlock({ [server.name]: serializeMcpServer(server.declaration) }, runtime, "seat");
    if (shape.length) {
      return { ok: false, error: `${label} MCP server "${server.name}" for this seat is not valid (${shape.join("; ")}); ${remedy}` };
    }
    const again = `switch it on again to accept the new binary (${setOff(`rig seat set-mcp <seat> ${shellWord(server.name)} on --reason ...`)}), or ${remedy}`;
    if (!io) {
      return { ok: false, error: `${label} MCP server "${server.name}" for this seat cannot start: this daemon has no path trust configured, so its command cannot be judged; ${remedy}` };
    }
    const place = mcpServerPlacementProblem(server.declaration, { seatCwd, specDir: server.specDir }, { requireExecutable: true }, io);
    if (place) {
      return { ok: false, error: `${label} MCP server "${server.name}" for this seat cannot start: ${place}; ${/does not exist$/.test(place) ? again : remedy}` };
    }
    const now = commandBinarySha256(server.declaration.command, io);
    if (now !== server.commandSha256) {
      return { ok: false, error: `${label} MCP server "${server.name}" for this seat cannot start: its command ${server.declaration.command} now resolves to a binary whose sha256 (${now ?? "unreadable"}) differs from the one switched on (${server.commandSha256}); ${again}` };
    }
    const fileProblem = mcpArgFileProblem(server.declaration.args, server.argFiles, io, { seatCwd });
    if (fileProblem) {
      return { ok: false, error: `${label} MCP server "${server.name}" for this seat cannot start: ${fileProblem}; if the change is intended, check the config file and switch it on again (${setOff(`rig seat set-mcp <seat> ${shellWord(server.name)} on --reason ...`)}), or ${remedy}` };
    }
  }
  return { ok: true, servers };
}

/**
 * Project `.pi/mcp.json` files from `seatCwd` up to the filesystem root whose `mcpServers`
 * table could merge with or override a seat-level `PI_CODING_AGENT_DIR/mcp.json` entry
 * (the Pi counterpart of the Codex 97aa027b merge-hazard check).
 */
export function piProjectMcpLayerFiles(seatCwd: string): string[] {
  const files: string[] = [];
  let d = nodePath.resolve(seatCwd);
  for (;;) {
    files.push(nodePath.join(d, ".pi", "mcp.json"));
    const up = nodePath.dirname(d);
    if (up === d) break;
    d = up;
  }
  return files;
}

/**
 * Server NAMES already defined in project `.pi/mcp.json` layers (name -> first file).
 * An unreadable or invalid existing `.pi/mcp.json` fails closed so a merge hazard
 * cannot be silently ignored.
 */
export function piMcpJsonServerNames(
  files: readonly string[],
  io: PathJudgeIo,
): { ok: true; names: Map<string, string> } | { ok: false; error: string } {
  const names = new Map<string, string>();
  for (const file of files) {
    if (!io.exists(file)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(io.readBytes(file).toString("utf-8"));
    } catch (err) {
      return { ok: false, error: `${file} cannot be read to rule out a same-named server (${(err as Error).message.split("\n")[0]})` };
    }
    const table = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)["mcpServers"]
      : undefined;
    if (table && typeof table === "object" && !Array.isArray(table)) {
      for (const name of Object.keys(table)) {
        if (!names.has(name)) names.set(name, file);
      }
    }
  }
  return { ok: true, names };
}

export type RenderedClaudeSeatMcp =
  | { readonly ok: true; readonly active: false }
  | { readonly ok: true; readonly active: true; readonly configJson: string; readonly allowedTools: readonly string[] }
  | { readonly ok: false; readonly error: string };

/**
 * Verify and render activated MCP servers for Claude Code:
 * - Per-seat JSON for `--mcp-config <file> --strict-mcp-config` (blocks `<cwd>/.mcp.json` bleed)
 * - Exact allowlist entries `mcp__<server>__<tool>` for `--allowedTools` (no custom proxy)
 */
export function renderClaudeSeatMcpConfig(
  selection: SeatMcpSelection | undefined,
  seatCwd: string,
  io: PathJudgeIo | undefined,
): RenderedClaudeSeatMcp {
  const verified = verifyActivatedSeatMcpServers(selection, seatCwd, io, "claude-code");
  if (!verified.ok) return verified;
  if (verified.servers.length === 0) return { ok: true, active: false };

  const mcpServers: Record<string, { command: string; args: string[] }> = {};
  const allowedTools: string[] = [];
  for (const server of verified.servers) {
    mcpServers[server.name] = {
      command: server.declaration.command,
      args: [...server.declaration.args],
    };
    for (const tool of [...server.declaration.enabledTools].sort()) {
      allowedTools.push(`mcp__${server.name}__${tool}`);
    }
  }
  return {
    ok: true,
    active: true,
    configJson: JSON.stringify({ mcpServers }, null, 2) + "\n",
    allowedTools,
  };
}

export type RenderedPiSeatMcp =
  | { readonly ok: true; readonly active: false }
  | { readonly ok: true; readonly active: true; readonly mcpJson: string }
  | { readonly ok: false; readonly error: string };

/**
 * Verify and render activated MCP servers for Pi's native per-seat `PI_CODING_AGENT_DIR/mcp.json`:
 * - Refuses collisions with any project `.pi/mcp.json` server name (97aa027b merge-hazard guard)
 * - Sets default server `exposure: "hidden"` and exposes ONLY `enabledTools` as `"direct"` via `toolExposure`
 */
export function renderPiSeatMcpConfig(
  selection: SeatMcpSelection | undefined,
  seatCwd: string,
  io: PathJudgeIo | undefined,
): RenderedPiSeatMcp {
  const verified = verifyActivatedSeatMcpServers(selection, seatCwd, io, "pi");
  if (!verified.ok) return verified;
  if (verified.servers.length === 0) return { ok: true, active: false };
  if (!io) {
    return { ok: false, error: "Pi MCP servers for this seat cannot start: this daemon has no path trust configured" };
  }

  const projectNames = piMcpJsonServerNames(piProjectMcpLayerFiles(seatCwd), io);
  if (!projectNames.ok) {
    return { ok: false, error: `Pi MCP servers for this seat cannot start: ${projectNames.error}` };
  }
  for (const server of verified.servers) {
    const definedIn = projectNames.names.get(server.name);
    if (definedIn) {
      return {
        ok: false,
        error: `Pi MCP server "${server.name}" for this seat cannot start: a server named "${server.name}" is already defined in ${definedIn}, and Pi's project/user mcp.json merge could inject ambient env or transport; remove or rename it there, or turn it off with: rig seat set-mcp <seat> ${server.name} off`,
      };
    }
  }

  const mcpServers: Record<string, Record<string, unknown>> = {};
  for (const server of verified.servers) {
    const toolExposure: Record<string, "direct"> = {};
    for (const tool of [...server.declaration.enabledTools].sort()) {
      toolExposure[tool] = "direct";
    }
    mcpServers[server.name] = {
      command: server.declaration.command,
      args: [...server.declaration.args],
      exposure: "hidden",
      toolExposure,
      ...(server.declaration.startupTimeoutSec !== undefined ? { startupTimeoutSec: server.declaration.startupTimeoutSec } : {}),
      ...(server.declaration.toolTimeoutSec !== undefined ? { toolTimeoutSec: server.declaration.toolTimeoutSec } : {}),
    };
  }
  return {
    ok: true,
    active: true,
    mcpJson: JSON.stringify({ mcpServers }, null, 2) + "\n",
  };
}
