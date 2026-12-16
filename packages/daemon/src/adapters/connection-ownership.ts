import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { endianness, networkInterfaces } from "node:os";
import { DARWIN_LSOF_DEFAULT_TIMEOUT_MS, listenersFor, ownershipVerdict, type ConnectedSocket, type ConnectionLocality, type ConnectionOwnership, type InspectionReason, type InspectionResult, type ListenerObservation, type ListeningSocket, type ObservedSocket, type SocketEndpoint } from "../domain/connection-ownership.js";
import { isLoopbackAddress } from "../domain/network/loopback-address.js";

/** Normalize IP spellings, including IPv4-mapped IPv6, before comparing connection tuples. */
export function canonicalAddress(address: string): string {
  const ip = address.replace(/^\[|\]$/g, "");
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family !== 6) throw new Error("Invalid socket address");
  const normalized = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);
  const [, highHex, lowHex] = mapped ?? [];
  if (highHex === undefined || lowHex === undefined) return normalized;
  const a = Number.parseInt(highHex, 16), b = Number.parseInt(lowHex, 16);
  return `${String(a >> 8)}.${String(a & 255)}.${String(b >> 8)}.${String(b & 255)}`;
}

function procEndpoint(value: string, byteOrder: "LE" | "BE"): SocketEndpoint {
  const match = /^([0-9a-fA-F]{8}|[0-9a-fA-F]{32}):([0-9a-fA-F]{4})$/.exec(value);
  const [, hex, portHex] = match ?? [];
  if (hex === undefined || portHex === undefined) throw new Error("Invalid proc socket endpoint");
  const words = hex.match(/.{8}/g);
  if (!words) throw new Error("Invalid proc socket endpoint");
  const bytes = words.flatMap((word) => {
    const octets = word.match(/.{2}/g);
    if (!octets) throw new Error("Invalid proc socket endpoint");
    return byteOrder === "LE" ? octets.reverse() : octets;
  });
  const address = bytes.length === 4 ? bytes.map((part) => Number.parseInt(part, 16)).join(".")
    : Array.from({ length: 8 }, (_, i) => {
      const high = bytes[i * 2], low = bytes[i * 2 + 1];
      if (high === undefined || low === undefined) throw new Error("Invalid proc socket endpoint");
      return `${high}${low}`;
    }).join(":");
  return { address: canonicalAddress(address), port: Number.parseInt(portHex, 16) };
}

export function procEstablished(tables: readonly string[], byteOrder: "LE" | "BE" = endianness()): ObservedSocket[] {
  const rows: ObservedSocket[] = [];
  for (const table of tables) {
    const lines = table.trim().split("\n");
    if (!lines.shift()?.includes("local_address")) throw new Error("Unrecognized socket table");
    for (const line of lines) {
      const fields = line.trim().split(/\s+/);
      const [, localField, remoteField, stateField, , , , uidField] = fields;
      if (fields.length < 4 || localField === undefined || remoteField === undefined || !/^[0-9A-Fa-f]{2}$/.test(stateField ?? "")) throw new Error("Malformed socket row");
      if (stateField !== "01") continue;
      if (fields.length < 10 || !/^\d+$/.test(uidField ?? "")) throw new Error("Missing socket uid");
      rows.push({ local: procEndpoint(localField, byteOrder), remote: procEndpoint(remoteField, byteOrder), uid: Number(uidField) });
    }
  }
  return rows;
}

/** The LISTEN rows (state 0A) of /proc/net/tcp and tcp6, with each socket's uid (workspaces-0xcq diagnostic). */
export function procListening(tables: readonly string[], byteOrder: "LE" | "BE" = endianness()): ListeningSocket[] {
  const rows: ListeningSocket[] = [];
  for (const table of tables) {
    const lines = table.trim().split("\n");
    if (!lines.shift()?.includes("local_address")) throw new Error("Unrecognized socket table");
    for (const line of lines) {
      const fields = line.trim().split(/\s+/);
      const [, localField, , stateField, , , , uidField] = fields;
      if (fields.length < 10 || localField === undefined || stateField !== "0A" || !/^\d+$/.test(uidField ?? "")) continue;
      const local = procEndpoint(localField, byteOrder);
      rows.push({ address: local.address, port: local.port, uid: Number(uidField) });
    }
  }
  return rows;
}

/** The listening sockets in `lsof -Fpun -sTCP:LISTEN` output, with the process and uid lsof names for each (workspaces-0xcq). */
export function lsofListening(output: string): ListeningSocket[] {
  const rows: ListeningSocket[] = [];
  let pid: number | undefined; let uid: number | undefined;
  for (const line of output.split("\n")) {
    if (/^p\d+$/.test(line)) { pid = Number(line.slice(1)); uid = undefined; continue; }
    if (/^u\d+$/.test(line)) { uid = Number(line.slice(1)); continue; }
    if (!line.startsWith("n") || uid === undefined || line.includes("->")) continue;
    const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(line.slice(1));
    const [, ipv6, host, portStr] = match ?? [];
    const raw = ipv6 ?? host;
    if (raw === undefined || portStr === undefined) continue;
    const address = raw === "*" ? "*" : canonicalAddress(raw);
    rows.push({ address, port: Number(portStr), uid, ...(pid === undefined ? {} : { pid }) });
  }
  return rows;
}

function lsofEndpoint(value: string): SocketEndpoint {
  const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(value);
  const [, ipv6, host, portStr] = match ?? [];
  const raw = ipv6 ?? host;
  if (raw === undefined || portStr === undefined) throw new Error("Invalid lsof endpoint");
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid lsof port");
  return { address: canonicalAddress(raw), port };
}

export function lsofEstablished(output: string): ObservedSocket[] {
  const rows: ObservedSocket[] = [];
  let uid: number | undefined;
  let processOpen = false;
  let fdOpen = false;
  for (const line of output.split("\n")) {
    if (!line) continue;
    if (/^p\d+$/.test(line)) {
      if (processOpen && uid === undefined) throw new Error("Missing process uid");
      if (fdOpen) throw new Error("Missing lsof socket");
      uid = undefined; processOpen = true; fdOpen = false; continue;
    }
    if (/^u\d+$/.test(line) && processOpen && uid === undefined) { uid = Number(line.slice(1)); continue; }
    // `lsof -Fpun` always emits `f<fd>` file-set headers before each `n` socket line (measured on macOS).
    // Only a numeric fd: a socket is never `cwd`, `txt` or `mem`, and `f12u` carries an access mode that `-Fpun` does not ask for.
    if (/^f\d+$/.test(line) && uid !== undefined && !fdOpen) { fdOpen = true; continue; }
    if (line.startsWith("n") && uid !== undefined) {
      const parts = line.slice(1).split("->");
      const [localPart, remotePart] = parts;
      if (parts.length !== 2 || localPart === undefined || remotePart === undefined) throw new Error("Invalid lsof socket");
      rows.push({ local: lsofEndpoint(localPart), remote: lsofEndpoint(remotePart), uid });
      fdOpen = false;
      continue;
    }
    throw new Error("Unexpected lsof field");
  }
  if (processOpen && uid === undefined) throw new Error("Missing process uid");
  if (fdOpen) throw new Error("Missing lsof socket");
  return rows;
}

export interface ConnectionInspection {
  platform: string;
  uid(): number | undefined;
  readTable(path: string): string;
  inspectDarwin(peer: SocketEndpoint, timeoutMs?: number): string;
  /** `lsof -Fpun -iTCP:<port> -sTCP:LISTEN` output (workspaces-0xcq diagnostic). */
  listDarwinListeners?(port: number, timeoutMs?: number): string;
}

export function connectionOwnership(inspection: ConnectionInspection): ConnectionOwnership {
  const recorded: WeakMap<ConnectedSocket, InspectionResult> = new WeakMap();
  const inspect = (connection: ConnectedSocket, timeoutMs?: number): InspectionResult => {
    try {
      const uid = inspection.uid();
      if (uid === undefined) return { ok: false, reason: "uid-unavailable" };
      const normalized: ConnectedSocket = {
        local: { ...connection.local, address: canonicalAddress(connection.local.address) },
        peer: { ...connection.peer, address: canonicalAddress(connection.peer.address) },
      };
      let rows: ObservedSocket[];
      if (inspection.platform === "linux") {
        rows = procEstablished([inspection.readTable("/proc/net/tcp"), inspection.readTable("/proc/net/tcp6")]);
      } else if (inspection.platform === "darwin") {
        const output = inspection.inspectDarwin(normalized.peer, timeoutMs);
        try { rows = lsofEstablished(output); } catch { throw new InspectionError("inspection-malformed"); }
      } else return { ok: false, reason: "inspection-unavailable" };
      return ownershipVerdict(normalized, rows, uid);
    } catch (error) {
      return { ok: false, reason: error instanceof InspectionError ? error.reason : "inspection-unavailable" };
    }
  };
  const listeners = (peer: SocketEndpoint, timeoutMs?: number): ListenerObservation => {
    try {
      const target: SocketEndpoint = { address: canonicalAddress(peer.address), port: peer.port };
      let rows: ListeningSocket[];
      if (inspection.platform === "linux") rows = procListening([inspection.readTable("/proc/net/tcp"), inspection.readTable("/proc/net/tcp6")]);
      else if (inspection.platform === "darwin" && inspection.listDarwinListeners) rows = lsofListening(inspection.listDarwinListeners(target.port, timeoutMs));
      else return { kind: "unavailable", reason: "inspection-unavailable" };
      return { kind: "observed", listeners: listenersFor(rows, target) };
    } catch (error) {
      return { kind: "unavailable", reason: error instanceof InspectionError ? error.reason : "inspection-unavailable" };
    }
  };
  return {
    inspect,
    listeners,
    lastInspection: (connection) => recorded.get(connection),
    ownedByCurrentUser: (connection, timeoutMs) => {
      const result = inspect(connection, timeoutMs);
      recorded.set(connection, result);
      return result.ok;
    },
  };
}

/** A failed inspection, with the reason the domain names it by (workspaces-clkz). */
class InspectionError extends Error {
  readonly reason: InspectionReason;
  constructor(reason: InspectionReason) {
    super(reason);
    this.reason = reason;
  }
}

/** lsof's run, judged: any spawn error, non-zero exit or stderr output fails closed, each with its own reason (warnings are not ignored). */
export function checkedLsofOutput(result: { error?: Error; status: number | null; stderr: string; stdout: string }): string {
  if (result.error) throw new InspectionError((result.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? "inspection-timeout" : "inspection-spawn-failed");
  if (result.status !== 0) throw new InspectionError("inspection-nonzero");
  if (result.stderr.trim()) throw new InspectionError("inspection-stderr");
  return result.stdout;
}

/** macOS's own lsof, by its fixed path: a seat's PATH may lack /usr/sbin or name another lsof (workspaces-clkz). */
export const DARWIN_LSOF = "/usr/sbin/lsof";

export const localConnectionOwnership: ConnectionOwnership = connectionOwnership({
  platform: process.platform,
  uid: () => process.getuid?.(),
  readTable: (path) => readFileSync(path, "utf8"),
  inspectDarwin: (peer, timeoutMs) => {
    const host = isIP(peer.address) === 6 ? `[${peer.address}]` : peer.address;
    const effectiveTimeout = timeoutMs === undefined
      ? DARWIN_LSOF_DEFAULT_TIMEOUT_MS
      : Math.max(1, Math.min(DARWIN_LSOF_DEFAULT_TIMEOUT_MS, Math.trunc(timeoutMs)));
    const result = spawnSync(DARWIN_LSOF, ["-nP", `-iTCP@${host}:${String(peer.port)}`, "-sTCP:ESTABLISHED", "-Fpun"], { encoding: "utf8", timeout: effectiveTimeout, maxBuffer: 1024 * 1024 });
    return checkedLsofOutput(result);
  },
  listDarwinListeners: (port, timeoutMs) => {
    const effectiveTimeout = Math.max(1, Math.min(DARWIN_LSOF_DEFAULT_TIMEOUT_MS, Math.trunc(timeoutMs ?? DARWIN_LSOF_DEFAULT_TIMEOUT_MS)));
    const result = spawnSync(DARWIN_LSOF, ["-nP", `-iTCP:${String(port)}`, "-sTCP:LISTEN", "-Fpun"], { encoding: "utf8", timeout: effectiveTimeout, maxBuffer: 1024 * 1024 });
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
