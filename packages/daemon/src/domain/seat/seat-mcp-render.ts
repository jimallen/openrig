// HarnessTax 3C + U8: pure domain verification and per-runtime rendering for activated
// seat MCP servers (Claude Code `--mcp-config <file> --strict-mcp-config` routed through
// OpenRig's stdio tool-filter proxy, Pi native `PI_CODING_AGENT_DIR/mcp.json` with
// `exposure: "hidden"` + `toolExposure` allowlist + Pi `-`/`_` name-collision normalization).
//
// Domain core: pure functions + node:path only; all filesystem/trust I/O goes through
// the narrow core-owned `PathJudgeIo` port.

import nodePath from "node:path";
import { setOff, shellWord } from "../active-occupant.js";
import { psArgvTokenHasWhitespace } from "../native-process-lineage.js";
import {
  commandBinarySha256,
  mcpArgFileProblem,
  mcpServerPlacementProblem,
  serializeMcpServer,
  validateMcpServersBlock,
  type PathJudgeIo,
  type SeatMcpSelection,
  type SeatMcpServer,
} from "../provider/ports.js";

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
      return { ok: false, error: `${label} MCP server "${server.name}" for this seat cannot start: ${place}; ${place.endsWith("does not exist") ? again : remedy}` };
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
 * Pi treats MCP server names that differ only in `-` vs `_` (or case) as the same
 * server, and a project `.pi/mcp.json` entry replaces the user/seat-level entry.
 * Normalizing both sides with this rule guarantees `my_srv` collides with `my-srv`.
 */
export function normalizePiMcpServerName(name: string): string {
  return name.trim().toLowerCase().replace(/_/g, "-");
}

/**
 * Server NAMES already defined in project `.pi/mcp.json` layers (normalized name -> `{ rawName, file }`).
 * An unreadable or invalid existing `.pi/mcp.json` fails closed so a merge hazard
 * cannot be silently ignored.
 */
export function piMcpJsonServerNames(
  files: readonly string[],
  io: PathJudgeIo,
): { ok: true; names: Map<string, { rawName: string; file: string }> } | { ok: false; error: string } {
  const names: Map<string, { rawName: string; file: string }> = new Map();
  for (const file of files) {
    if (!io.exists(file)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(io.readBytes(file).toString("utf-8"));
    } catch (err) {
      const message = (err as Error).message;
      const newline = message.indexOf("\n");
      const firstLine = newline === -1 ? message : message.slice(0, newline);
      return { ok: false, error: `${file} cannot be read to rule out a same-named server (${firstLine})` };
    }
    const table = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)["mcpServers"]
      : undefined;
    if (table && typeof table === "object" && !Array.isArray(table)) {
      for (const rawName of Object.keys(table)) {
        const key = normalizePiMcpServerName(rawName);
        if (!names.has(key)) names.set(key, { rawName, file });
      }
    }
  }
  return { ok: true, names };
}

export type RenderedClaudeSeatMcp =
  | { readonly ok: true; readonly active: false }
  | { readonly ok: true; readonly active: true; readonly configJson: string; readonly allowedTools: readonly string[] }
  | { readonly ok: false; readonly error: string };

export interface ClaudeMcpProxyOptions {
  /** Absolute path to OpenRig's compiled `mcp-tool-filter-proxy.js` entrypoint. */
  proxyEntryPath: string;
  /** Node executable used to run the proxy (passed in from the adapter; domain never reads `process`). */
  nodeExecPath: string;
}

export type ResolvedClaudeMcpConfigPath =
  | { readonly ok: true; readonly configPath: string }
  | { readonly ok: false; readonly error: string };

/**
 * Resolve `<mcpConfigRoot>/<safeName>.mcp.json` for Claude's `--mcp-config` flag and enforce
 * the ps-argv single-token invariant (workspaces-t2u2). Fails closed when `mcpConfigRoot` is
 * missing or when the resolved path contains whitespace (which would split in flattened `ps`
 * output and break strict Claude identity verification).
 */
export function resolveClaudeSeatMcpConfigPath(
  mcpConfigRoot: string | null | undefined,
  sessionName: string,
): ResolvedClaudeMcpConfigPath {
  if (!mcpConfigRoot) {
    return {
      ok: false,
      error: "Claude Code MCP servers for this seat cannot start: no state directory is configured for per-seat MCP config files",
    };
  }
  const safeName = sessionName.replace(/[^A-Za-z0-9._@-]/g, "_");
  const configPath = nodePath.join(mcpConfigRoot, `${safeName}.mcp.json`);
  if (psArgvTokenHasWhitespace(configPath)) {
    return {
      ok: false,
      error: `Claude Code MCP servers for this seat cannot start: --mcp-config path ${JSON.stringify(configPath)} contains whitespace (ps flattens argv on whitespace and strict Claude identity verification would fail closed; set OPENRIG_HOME to a path without whitespace)`,
    };
  }
  return { ok: true, configPath };
}

/**
 * Verify and render activated MCP servers for Claude Code:
 * - Per-seat JSON for `--mcp-config <file> --strict-mcp-config` (blocks `<cwd>/.mcp.json` bleed)
 * - Routes every stdio server through OpenRig's `mcp-tool-filter-proxy.js` so unlisted tools
 *   are filtered out of `tools/list` AND rejected on `tools/call` (even under bypassPermissions),
 *   and re-verifies the binary's SHA-256 pin before spawning.
 * - Also returns `allowedTools` (`mcp__<server>__<tool>`) so Claude Code keeps pre-approving
 *   allowlisted tools under non-bypass permission modes alongside the proxy filter.
 */
export function renderClaudeSeatMcpConfig(
  selection: SeatMcpSelection | undefined,
  seatCwd: string,
  io: PathJudgeIo | undefined,
  proxyOpts?: ClaudeMcpProxyOptions,
): RenderedClaudeSeatMcp {
  const verified = verifyActivatedSeatMcpServers(selection, seatCwd, io, "claude-code");
  if (!verified.ok) return verified;
  if (verified.servers.length === 0) return { ok: true, active: false };
  if (!proxyOpts?.proxyEntryPath || !proxyOpts.nodeExecPath) {
    return {
      ok: false,
      error: "Claude Code MCP servers for this seat cannot start: no stdio tool-filter proxy entrypoint or node executable is configured",
    };
  }

  const nodeExec = proxyOpts.nodeExecPath;
  const mcpServers: Record<string, { command: string; args: string[] }> = {};
  const allowedTools: string[] = [];
  for (const server of verified.servers) {
    const serverTools = [...server.declaration.enabledTools].sort();
    const proxyArgs: string[] = [
      proxyOpts.proxyEntryPath,
      "--command", server.declaration.command,
      "--sha256", server.commandSha256,
      "--allow", serverTools.join(","),
    ];
    for (const arg of server.declaration.args) {
      proxyArgs.push("--arg", arg);
    }
    mcpServers[server.name] = {
      command: nodeExec,
      args: proxyArgs,
    };
    for (const tool of serverTools) {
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
    const collision = projectNames.names.get(normalizePiMcpServerName(server.name));
    if (collision) {
      return {
        ok: false,
        error: `Pi MCP server "${server.name}" for this seat cannot start: a colliding server named "${collision.rawName}" is already defined in ${collision.file}, and Pi's project/user mcp.json merge (which equates '-' and '_') could inject ambient env or transport; remove or rename it there, or turn it off with: rig seat set-mcp <seat> ${server.name} off`,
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
