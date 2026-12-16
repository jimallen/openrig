// HarnessTax U8 F1: stdio MCP tool-filter proxy for Claude Code seats.
//
// Verifies the declared stdio server binary's SHA-256 pin + regular executable file status
// BEFORE spawning (argv only, zero shell), then filters JSON-RPC `tools/list` responses and
// blocks unlisted `tools/call` requests through the pure domain rules in `domain/mcp-tool-filter.ts`.
//
// Standalone Node entrypoint (compiled to `dist/adapters/mcp-tool-filter-proxy.js`; zero
// daemon runtime dependencies).

import { createHash } from "node:crypto";
import fs from "node:fs";
import nodePath from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  filterMcpClientMessage,
  filterMcpServerMessage,
  parseJsonRpcObject,
  type JsonRpcId,
} from "../domain/mcp-tool-filter.js";

export interface McpProxyArgs {
  command: string;
  sha256: string;
  allowedTools: string[];
  serverArgs: string[];
}

export function parseMcpProxyArgs(argv: string[]): McpProxyArgs {
  let command: string | undefined;
  let sha256: string | undefined;
  let allowedTools: string[] | undefined;
  const serverArgs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === undefined) throw new Error(`missing argument at index ${String(i)}`);
    const next = (): string => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${flag} requires a value`);
      return value;
    };
    switch (flag) {
      case "--command": command = next(); break;
      case "--sha256": sha256 = next(); break;
      case "--allow": {
        const raw = next();
        allowedTools = raw.length === 0 ? [] : raw.split(",").map((s) => s.trim()).filter(Boolean);
        break;
      }
      case "--arg": serverArgs.push(next()); break;
      default:
        throw new Error(`unknown argument: ${flag}`);
    }
  }
  if (!command || !nodePath.isAbsolute(command)) {
    throw new Error("--command must be an absolute path");
  }
  if (!sha256 || !/^[a-f0-9]{64}$/i.test(sha256)) {
    throw new Error("--sha256 must be a 64-character hex digest");
  }
  if (allowedTools === undefined) {
    throw new Error("--allow is required");
  }
  return { command, sha256: sha256.toLowerCase(), allowedTools, serverArgs };
}

/**
 * Re-verify the declared stdio MCP binary before spawning:
 * resolves realpath, confirms regular executable file, and checks exact SHA-256 digest.
 */
export function verifyPinnedMcpBinary(command: string, expectedSha256: string): { ok: true; realPath: string } | { ok: false; error: string } {
  let realPath: string;
  try {
    realPath = fs.realpathSync(command);
  } catch (err) {
    return { ok: false, error: `MCP server binary "${command}" could not be resolved: ${(err as Error).message}` };
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
  } catch (err) {
    return { ok: false, error: `MCP server binary "${realPath}" could not be stat'd: ${(err as Error).message}` };
  }
  if (!stat.isFile()) {
    return { ok: false, error: `MCP server binary "${realPath}" is not a regular file` };
  }
  if ((stat.mode & 0o111) === 0) {
    return { ok: false, error: `MCP server binary "${realPath}" is not executable` };
  }
  let actualSha: string;
  try {
    actualSha = createHash("sha256").update(fs.readFileSync(realPath)).digest("hex").toLowerCase();
  } catch (err) {
    return { ok: false, error: `MCP server binary "${realPath}" could not be read: ${(err as Error).message}` };
  }
  if (actualSha !== expectedSha256.toLowerCase()) {
    return {
      ok: false,
      error: `MCP server binary "${command}" sha256 mismatch (actual ${actualSha}, expected ${expectedSha256.toLowerCase()}); refusing to spawn`,
    };
  }
  return { ok: true, realPath };
}

export async function runMcpToolFilterProxy(argv: string[] = process.argv.slice(2)): Promise<number> {
  let args: McpProxyArgs;
  try {
    args = parseMcpProxyArgs(argv);
  } catch (err) {
    process.stderr.write(`[openrig-mcp-proxy] ${(err as Error).message}\n`);
    return 2;
  }

  const verified = verifyPinnedMcpBinary(args.command, args.sha256);
  if (!verified.ok) {
    process.stderr.write(`[openrig-mcp-proxy] ${verified.error}\n`);
    return 126;
  }

  const allowed: Set<string> = new Set(args.allowedTools);
  const pendingToolsListIds: Set<JsonRpcId> = new Set();
  const verifiedBin = verified.realPath;

  const child = spawn(verifiedBin, args.serverArgs, {
    stdio: ["pipe", "pipe", "inherit"],
    shell: false,
  });

  const writeClient = (payload: unknown): void => {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  };
  const writeServer = (payload: unknown): void => {
    if (!child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    }
  };

  const clientRl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  clientRl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { return; }

    if (Array.isArray(parsed)) {
      const toForward: unknown[] = [];
      const immediateResponses: unknown[] = [];
      for (const item of parsed) {
        const obj = parseJsonRpcObject(item);
        if (!obj) continue;
        const decision = filterMcpClientMessage(obj, allowed);
        if (decision.kind === "reject") {
          immediateResponses.push(decision.response);
        } else {
          if (decision.trackToolsListId !== undefined) pendingToolsListIds.add(decision.trackToolsListId);
          toForward.push(obj);
        }
      }
      if (immediateResponses.length > 0) writeClient(immediateResponses);
      if (toForward.length > 0) writeServer(toForward);
      return;
    }

    const obj = parseJsonRpcObject(parsed);
    if (!obj) return;
    const decision = filterMcpClientMessage(obj, allowed);
    if (decision.kind === "reject") {
      writeClient(decision.response);
      return;
    }
    if (decision.trackToolsListId !== undefined) pendingToolsListIds.add(decision.trackToolsListId);
    writeServer(obj);
  });
  clientRl.on("close", () => {
    try { child.stdin.end(); } catch { /* ignore */ }
  });

  const serverRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  serverRl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch {
      process.stdout.write(`${line}\n`);
      return;
    }
    if (Array.isArray(parsed)) {
      const items: unknown[] = parsed;
      const filtered: unknown[] = items.map((item): unknown => {
        const obj = parseJsonRpcObject(item);
        return obj ? filterMcpServerMessage(obj, pendingToolsListIds, allowed) : item;
      });
      writeClient(filtered);
      return;
    }
    const obj = parseJsonRpcObject(parsed);
    if (!obj) {
      writeClient(parsed);
      return;
    }
    writeClient(filterMcpServerMessage(obj, pendingToolsListIds, allowed));
  });

  return new Promise<number>((resolve) => {
    let done = false;
    const finish = (code: number): void => {
      if (done) return;
      done = true;
      clientRl.close();
      serverRl.close();
      resolve(code);
    };
    child.on("error", (err) => {
      process.stderr.write(`[openrig-mcp-proxy] failed to spawn MCP server: ${err.message}\n`);
      finish(126);
    });
    child.on("exit", (code, signal) => {
      finish(signal ? 1 : (code ?? 0));
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(nodePath.resolve(process.argv[1])).href) {
  runMcpToolFilterProxy().then((code) => {
    process.exitCode = code;
  }).catch((err: unknown) => {
    process.stderr.write(`[openrig-mcp-proxy] ${(err as Error).message}\n`);
    process.exitCode = 1;
  });
}
