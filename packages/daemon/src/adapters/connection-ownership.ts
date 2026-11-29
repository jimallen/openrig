import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { endianness, networkInterfaces } from "node:os";
import { serverOwnedByUser, type ConnectedSocket, type ConnectionLocality, type ConnectionOwnership, type ObservedSocket, type SocketEndpoint } from "../domain/connection-ownership.js";
import { isLoopbackAddress } from "../domain/terminal-token-policy.js";

/** Normalize IP spellings, including IPv4-mapped IPv6, before comparing connection tuples. */
export function canonicalAddress(address: string): string {
  const ip = address.replace(/^\[|\]$/g, "");
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family !== 6) throw new Error("Invalid socket address");
  const normalized = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);
  if (!mapped) return normalized;
  const a = Number.parseInt(mapped[1]!, 16), b = Number.parseInt(mapped[2]!, 16);
  return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
}

function procEndpoint(value: string, byteOrder: "LE" | "BE"): SocketEndpoint {
  const match = /^([0-9a-fA-F]{8}|[0-9a-fA-F]{32}):([0-9a-fA-F]{4})$/.exec(value);
  if (!match) throw new Error("Invalid proc socket endpoint");
  const hex = match[1]!;
  const bytes = hex.match(/.{8}/g)!.flatMap((word) => {
    const octets = word.match(/.{2}/g)!;
    return byteOrder === "LE" ? octets.reverse() : octets;
  });
  const address = bytes.length === 4 ? bytes.map((part) => Number.parseInt(part, 16)).join(".")
    : Array.from({ length: 8 }, (_, i) => `${bytes[i * 2]}${bytes[i * 2 + 1]}`).join(":");
  return { address: canonicalAddress(address), port: Number.parseInt(match[2]!, 16) };
}

export function procEstablished(tables: readonly string[], byteOrder: "LE" | "BE" = endianness()): ObservedSocket[] {
  const rows: ObservedSocket[] = [];
  for (const table of tables) {
    const lines = table.trim().split("\n");
    if (!lines.shift()?.includes("local_address")) throw new Error("Unrecognized socket table");
    for (const line of lines) {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 4 || !/^[0-9A-Fa-f]{2}$/.test(fields[3] ?? "")) throw new Error("Malformed socket row");
      if (fields[3] !== "01") continue;
      if (fields.length < 10 || !/^\d+$/.test(fields[7] ?? "")) throw new Error("Missing socket uid");
      rows.push({ local: procEndpoint(fields[1]!, byteOrder), remote: procEndpoint(fields[2]!, byteOrder), uid: Number(fields[7]) });
    }
  }
  return rows;
}

function lsofEndpoint(value: string): SocketEndpoint {
  const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(value);
  if (!match) throw new Error("Invalid lsof endpoint");
  const port = Number(match[3]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid lsof port");
  return { address: canonicalAddress(match[1] ?? match[2]!), port };
}

export function lsofEstablished(output: string): ObservedSocket[] {
  const rows: ObservedSocket[] = [];
  let uid: number | undefined;
  let processOpen = false;
  for (const line of output.split("\n")) {
    if (!line) continue;
    if (/^p\d+$/.test(line)) {
      if (processOpen && uid === undefined) throw new Error("Missing process uid");
      uid = undefined; processOpen = true; continue;
    }
    if (/^u\d+$/.test(line) && processOpen && uid === undefined) { uid = Number(line.slice(1)); continue; }
    if (line.startsWith("n") && uid !== undefined) {
      const parts = line.slice(1).split("->");
      if (parts.length !== 2) throw new Error("Invalid lsof socket");
      rows.push({ local: lsofEndpoint(parts[0]!), remote: lsofEndpoint(parts[1]!), uid });
      continue;
    }
    throw new Error("Unexpected lsof field");
  }
  if (processOpen && uid === undefined) throw new Error("Missing process uid");
  return rows;
}

export interface ConnectionInspection {
  platform: string;
  uid(): number | undefined;
  readTable(path: string): string;
  inspectDarwin(peer: SocketEndpoint): string;
}

export function connectionOwnership(inspection: ConnectionInspection): ConnectionOwnership {
  return {
    ownedByCurrentUser(connection) {
      try {
        const uid = inspection.uid();
        if (uid === undefined) return false;
        const normalized: ConnectedSocket = {
          local: { ...connection.local, address: canonicalAddress(connection.local.address) },
          peer: { ...connection.peer, address: canonicalAddress(connection.peer.address) },
        };
        let rows: ObservedSocket[];
        if (inspection.platform === "linux") {
          rows = procEstablished([inspection.readTable("/proc/net/tcp"), inspection.readTable("/proc/net/tcp6")]);
        } else if (inspection.platform === "darwin") {
          rows = lsofEstablished(inspection.inspectDarwin(normalized.peer));
        } else return false;
        return serverOwnedByUser(normalized, rows, uid);
      } catch { return false; }
    },
  };
}

export function checkedLsofOutput(result: { error?: Error; status: number | null; stderr: string; stdout: string }): string {
  if (result.error || result.status !== 0 || result.stderr.trim()) throw new Error("Connection inspection failed");
  return result.stdout;
}

export const localConnectionOwnership = connectionOwnership({
  platform: process.platform,
  uid: () => process.getuid?.(),
  readTable: (path) => readFileSync(path, "utf8"),
  inspectDarwin: (peer) => {
    const host = isIP(peer.address) === 6 ? `[${peer.address}]` : peer.address;
    const result = spawnSync("lsof", ["-nP", `-iTCP@${host}:${peer.port}`, "-sTCP:ESTABLISHED", "-Fpun"], { encoding: "utf8", timeout: 3000, maxBuffer: 1024 * 1024 });
    return checkedLsofOutput(result);
  },
});

/** Inspect the actual peer, after DNS resolution, against this host's interface addresses. */
export const localConnectionLocality: ConnectionLocality = {
  isLocal(connection) {
    const peer = canonicalAddress(connection.peer.address);
    if (isLoopbackAddress(peer)) return true;
    const interfaces = Object.values(networkInterfaces()).flatMap((entries) => entries ?? []);
    if (interfaces.length === 0) throw new Error("Local interfaces unavailable");
    return interfaces.some((entry) => canonicalAddress(entry.address) === peer);
  },
};
