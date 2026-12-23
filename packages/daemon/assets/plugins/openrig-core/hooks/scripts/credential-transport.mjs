/** @import { ListeningSocket } from "../../../../../src/domain/connection-ownership.js" */
/** @import { SocketEndpoint } from "../../../../../src/domain/connection-ownership.js" */
/** @import { ConnectedSocket } from "../../../../../src/domain/connection-ownership.js" */
/** @import { ObservedSocket } from "../../../../../src/domain/connection-ownership.js" */
/** @import { InspectionResult } from "../../../../../src/domain/connection-ownership.js" */
/** @import { WithheldReason } from "../../../../../src/domain/connection-ownership.js" */
/** @import { ConnectionInspection } from "../../../../../src/adapters/connection-ownership.js" */
/** @import { ConnectionOwnership } from "../../../../../src/domain/connection-ownership.js" */
/** @import { ListenerObservation } from "../../../../../src/domain/connection-ownership.js" */
/** @import { InspectionReason } from "../../../../../src/domain/connection-ownership.js" */
/** @import { ConnectionLocality } from "../../../../../src/domain/connection-ownership.js" */
/** @import { PeerProofResponse } from "../../../../../src/domain/seat-identity/peer-proof.js" */
/** @import { ConnectionEnds } from "../../../../../src/domain/seat-identity/peer-proof.js" */
/** @import { ConnectionEnd } from "../../../../../src/domain/seat-identity/peer-proof.js" */
/** @import { PeerProofVerdict } from "../../../../../src/domain/seat-identity/peer-proof.js" */
/** @import { RedirectPolicy } from "../../../../../src/adapters/verified-credential-fetch.js" */
/** @import { CredentialProtection } from "../../../../../src/adapters/verified-credential-fetch.js" */
/** @import { OwnershipRetryTiming } from "../../../../../src/adapters/verified-credential-fetch.js" */
/** @typedef {(url: URL, options: RequestInit, headers: Headers) => Promise<Response>} RedirectHop */
/** @import { Socket } from "node:net" */
/** @typedef {{ readonly connected: Socket; readonly agent: http.Agent }} ProofConnection */
/** @typedef {{ aborted(): boolean; onAbort(): void; onSocketGone(): void; setRetryTimer(timer: ReturnType<typeof setTimeout> | undefined): void; done(verified: boolean, reason: WithheldReason, timing?: OwnershipRetryTiming): void }} OwnershipVerificationHooks */
// packages/daemon/src/domain/connection-ownership.ts
const WILDCARD_ADDRESSES = /* @__PURE__ */ new Set(["0.0.0.0", "::", "*"]);
/**
 * @param {readonly ListeningSocket[]} rows
 * @param {SocketEndpoint} peer
 * @returns {ListeningSocket[]}
 */
function listenersFor(rows, peer) {
  return rows.filter((row) => row.port === peer.port && (row.address === peer.address || WILDCARD_ADDRESSES.has(row.address)));
}
/**
 * @param {ConnectedSocket} connection
 * @param {readonly ObservedSocket[]} rows
 * @param {number} uid
 * @returns {InspectionResult}
 */
function ownershipVerdict(connection, rows, uid) {
  const matches = rows.filter((row) => row.local.address === connection.peer.address && row.local.port === connection.peer.port && row.remote.address === connection.local.address && row.remote.port === connection.local.port);
  if (matches.length === 1 && matches[0]?.uid === uid) return { ok: true };
  return { ok: false, reason: matches.length > 1 ? "ambiguous-socket" : matches.length === 1 ? "uid-mismatch" : "no-matching-socket" };
}
/**
 * @param {ConnectedSocket} connection
 * @param {readonly ObservedSocket[]} rows
 * @param {number} uid
 * @returns {boolean}
 */
function serverOwnedByUser(connection, rows, uid) {
  return ownershipVerdict(connection, rows, uid).ok;
}
/**
 * @param {WithheldReason} reason
 * @returns {boolean}
 */
function isUnfinishedPeerProof(reason) {
  return reason === "peer-proof-timeout" || reason === "peer-proof-connection-lost";
}
/**
 * @param {string | undefined} method
 * @param {boolean} hasCredential
 * @returns {boolean}
 */
function requiresCredentialProtection(method, hasCredential) {
  const verb = (method ?? "GET").toUpperCase();
  return hasCredential && verb !== "GET" && verb !== "HEAD";
}
const OWNER_VERIFICATION_RETRY_BUDGET_MS = 1e4;
const OWNER_VERIFICATION_HTTP_HEADROOM_MS = 5e3;
/** @type {typeof OWNER_VERIFICATION_RETRY_BUDGET_MS} */
const NO_MATCHING_SOCKET_RETRY_BUDGET_MS = OWNER_VERIFICATION_RETRY_BUDGET_MS;
const NO_MATCHING_SOCKET_INITIAL_DELAY_MS = 25;
const NO_MATCHING_SOCKET_MAX_DELAY_MS = 800;
const DARWIN_LSOF_DEFAULT_TIMEOUT_MS = 5e3;
/**
 * @param {WithheldReason} reason
 * @returns {boolean}
 */
function isTransientOwnershipReason(reason) {
  return reason === "no-matching-socket" || reason === "inspection-timeout" || reason === "ambiguous-socket";
}
/**
 * @param {number} [budgetMs]
 * @returns {number}
 */
function normalizeOwnershipRetryBudgetMs(budgetMs) {
  if (budgetMs === void 0 || !Number.isFinite(budgetMs)) return OWNER_VERIFICATION_RETRY_BUDGET_MS;
  return Math.max(1, Math.min(OWNER_VERIFICATION_RETRY_BUDGET_MS, Math.trunc(budgetMs)));
}
/**
 * @param {number} clientTimeoutMs
 * @param {boolean} callerSpecifiedTimeout
 * @param {number} [requestedBudgetMs]
 * @returns {{ effectiveTimeoutMs: number; verifyBudgetMs: number; }}
 */
function ownerVerificationBudgetForClientTimeout(clientTimeoutMs, callerSpecifiedTimeout, requestedBudgetMs) {
  const defaultBudget = normalizeOwnershipRetryBudgetMs(requestedBudgetMs);
  if (!callerSpecifiedTimeout) {
    return {
      effectiveTimeoutMs: Math.max(clientTimeoutMs, defaultBudget + OWNER_VERIFICATION_HTTP_HEADROOM_MS),
      verifyBudgetMs: defaultBudget
    };
  }
  if (clientTimeoutMs >= defaultBudget + OWNER_VERIFICATION_HTTP_HEADROOM_MS) {
    return { effectiveTimeoutMs: clientTimeoutMs, verifyBudgetMs: defaultBudget };
  }
  const reserveMs = Math.min(500, Math.floor(clientTimeoutMs * 0.2));
  const verifyBudgetMs = Math.max(1, Math.min(defaultBudget, Math.trunc(clientTimeoutMs - reserveMs)));
  return { effectiveTimeoutMs: clientTimeoutMs, verifyBudgetMs };
}
/**
 * @param {number} elapsedMs
 * @param {number} [budgetMs]
 * @returns {number}
 */
function remainingInspectionTimeoutMs(elapsedMs, budgetMs = OWNER_VERIFICATION_RETRY_BUDGET_MS) {
  return Math.max(0, Math.min(budgetMs, Math.ceil(budgetMs - elapsedMs)));
}
/**
 * @param {number} attempt
 * @param {number} elapsedMs
 * @param {number} [budgetMs]
 * @returns {number | null}
 */
function nextNoMatchingSocketRetryDelayMs(attempt, elapsedMs, budgetMs = OWNER_VERIFICATION_RETRY_BUDGET_MS) {
  const remaining = budgetMs - elapsedMs;
  if (remaining <= 0) return null;
  const step = Math.min(NO_MATCHING_SOCKET_MAX_DELAY_MS, NO_MATCHING_SOCKET_INITIAL_DELAY_MS * 2 ** Math.max(0, attempt));
  return Math.min(step, remaining);
}

// packages/daemon/src/adapters/connection-ownership.ts
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { endianness, networkInterfaces } from "node:os";

// packages/daemon/src/domain/network/loopback-address.ts
/**
 * @param {string | null | undefined} address
 * @returns {boolean}
 */
function isLoopbackAddress(address) {
  if (!address) return false;
  const a = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (a === "localhost" || a === "::1") return true;
  const v4 = a.startsWith("::ffff:") ? a.slice("::ffff:".length) : a;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

// packages/daemon/src/adapters/connection-ownership.ts
/**
 * @param {string} address
 * @returns {string}
 */
function canonicalAddress(address) {
  const ip = address.replace(/^\[|\]$/g, "");
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family !== 6) throw new Error("Invalid socket address");
  const normalized = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);
  const [, highHex, lowHex] = mapped ?? [];
  if (highHex === void 0 || lowHex === void 0) return normalized;
  const a = Number.parseInt(highHex, 16), b = Number.parseInt(lowHex, 16);
  return `${String(a >> 8)}.${String(a & 255)}.${String(b >> 8)}.${String(b & 255)}`;
}
/**
 * @param {string} value
 * @param {"LE" | "BE"} byteOrder
 * @returns {SocketEndpoint}
 */
function procEndpoint(value, byteOrder) {
  const match = /^([0-9a-fA-F]{8}|[0-9a-fA-F]{32}):([0-9a-fA-F]{4})$/.exec(value);
  const [, hex, portHex] = match ?? [];
  if (hex === void 0 || portHex === void 0) throw new Error("Invalid proc socket endpoint");
  const words = hex.match(/.{8}/g);
  if (!words) throw new Error("Invalid proc socket endpoint");
  const bytes = words.flatMap((word) => {
    const octets = word.match(/.{2}/g);
    if (!octets) throw new Error("Invalid proc socket endpoint");
    return byteOrder === "LE" ? octets.reverse() : octets;
  });
  const address = bytes.length === 4 ? bytes.map((part) => Number.parseInt(part, 16)).join(".") : Array.from({ length: 8 }, (_, i) => {
    const high = bytes[i * 2], low = bytes[i * 2 + 1];
    if (high === void 0 || low === void 0) throw new Error("Invalid proc socket endpoint");
    return `${high}${low}`;
  }).join(":");
  return { address: canonicalAddress(address), port: Number.parseInt(portHex, 16) };
}
/**
 * @param {readonly string[]} tables
 * @param {"LE" | "BE"} [byteOrder]
 * @returns {ObservedSocket[]}
 */
function procEstablished(tables, byteOrder = endianness()) {
  /** @type {ObservedSocket[]} */
  const rows = [];
  for (const table of tables) {
    const lines = table.trim().split("\n");
    if (!lines.shift()?.includes("local_address")) throw new Error("Unrecognized socket table");
    for (const line of lines) {
      const fields = line.trim().split(/\s+/);
      const [, localField, remoteField, stateField, , , , uidField] = fields;
      if (fields.length < 4 || localField === void 0 || remoteField === void 0 || !/^[0-9A-Fa-f]{2}$/.test(stateField ?? "")) throw new Error("Malformed socket row");
      if (stateField !== "01") continue;
      if (fields.length < 10 || !/^\d+$/.test(uidField ?? "")) throw new Error("Missing socket uid");
      rows.push({ local: procEndpoint(localField, byteOrder), remote: procEndpoint(remoteField, byteOrder), uid: Number(uidField) });
    }
  }
  return rows;
}
/**
 * @param {readonly string[]} tables
 * @param {"LE" | "BE"} [byteOrder]
 * @returns {ListeningSocket[]}
 */
function procListening(tables, byteOrder = endianness()) {
  /** @type {ListeningSocket[]} */
  const rows = [];
  for (const table of tables) {
    const lines = table.trim().split("\n");
    if (!lines.shift()?.includes("local_address")) throw new Error("Unrecognized socket table");
    for (const line of lines) {
      const fields = line.trim().split(/\s+/);
      const [, localField, , stateField, , , , uidField] = fields;
      if (fields.length < 10 || localField === void 0 || stateField !== "0A" || !/^\d+$/.test(uidField ?? "")) continue;
      const local = procEndpoint(localField, byteOrder);
      rows.push({ address: local.address, port: local.port, uid: Number(uidField) });
    }
  }
  return rows;
}
/**
 * @param {string} output
 * @returns {ListeningSocket[]}
 */
function lsofListening(output) {
  /** @type {ListeningSocket[]} */
  const rows = [];
  /** @type {number | undefined} */
  let pid;
  /** @type {number | undefined} */
  let uid;
  for (const line of output.split("\n")) {
    if (/^p\d+$/.test(line)) {
      pid = Number(line.slice(1));
      uid = void 0;
      continue;
    }
    if (/^u\d+$/.test(line)) {
      uid = Number(line.slice(1));
      continue;
    }
    if (!line.startsWith("n") || uid === void 0 || line.includes("->")) continue;
    const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(line.slice(1));
    const [, ipv6, host, portStr] = match ?? [];
    const raw = ipv6 ?? host;
    if (raw === void 0 || portStr === void 0) continue;
    const address = raw === "*" ? "*" : canonicalAddress(raw);
    rows.push({ address, port: Number(portStr), uid, ...pid === void 0 ? {} : { pid } });
  }
  return rows;
}
/**
 * @param {string} value
 * @returns {SocketEndpoint}
 */
function lsofEndpoint(value) {
  const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(value);
  const [, ipv6, host, portStr] = match ?? [];
  const raw = ipv6 ?? host;
  if (raw === void 0 || portStr === void 0) throw new Error("Invalid lsof endpoint");
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid lsof port");
  return { address: canonicalAddress(raw), port };
}
/**
 * @param {string} output
 * @returns {ObservedSocket[]}
 */
function lsofEstablished(output) {
  /** @type {ObservedSocket[]} */
  const rows = [];
  /** @type {number | undefined} */
  let uid;
  let processOpen = false;
  let fdOpen = false;
  for (const line of output.split("\n")) {
    if (!line) continue;
    if (/^p\d+$/.test(line)) {
      if (processOpen && uid === void 0) throw new Error("Missing process uid");
      if (fdOpen) throw new Error("Missing lsof socket");
      uid = void 0;
      processOpen = true;
      fdOpen = false;
      continue;
    }
    if (/^u\d+$/.test(line) && processOpen && uid === void 0) {
      uid = Number(line.slice(1));
      continue;
    }
    if (/^f\d+$/.test(line) && uid !== void 0 && !fdOpen) {
      fdOpen = true;
      continue;
    }
    if (line.startsWith("n") && uid !== void 0) {
      const parts = line.slice(1).split("->");
      const [localPart, remotePart] = parts;
      if (parts.length !== 2 || localPart === void 0 || remotePart === void 0) throw new Error("Invalid lsof socket");
      rows.push({ local: lsofEndpoint(localPart), remote: lsofEndpoint(remotePart), uid });
      fdOpen = false;
      continue;
    }
    throw new Error("Unexpected lsof field");
  }
  if (processOpen && uid === void 0) throw new Error("Missing process uid");
  if (fdOpen) throw new Error("Missing lsof socket");
  return rows;
}
/**
 * @param {ConnectionInspection} inspection
 * @returns {ConnectionOwnership}
 */
function connectionOwnership(inspection) {
  /** @type {WeakMap<ConnectedSocket, InspectionResult>} */
  const recorded = /* @__PURE__ */ new WeakMap();
  /**
   * @param {ConnectedSocket} connection
   * @param {number} [timeoutMs]
   * @returns {InspectionResult}
   */
  const inspect = (connection, timeoutMs) => {
    try {
      const uid = inspection.uid();
      if (uid === void 0) return { ok: false, reason: "uid-unavailable" };
      /** @type {ConnectedSocket} */
      const normalized = {
        local: { ...connection.local, address: canonicalAddress(connection.local.address) },
        peer: { ...connection.peer, address: canonicalAddress(connection.peer.address) }
      };
      /** @type {ObservedSocket[]} */
      let rows;
      if (inspection.platform === "linux") {
        rows = procEstablished([inspection.readTable("/proc/net/tcp"), inspection.readTable("/proc/net/tcp6")]);
      } else if (inspection.platform === "darwin") {
        const output = inspection.inspectDarwin(normalized.peer, timeoutMs);
        try {
          rows = lsofEstablished(output);
        } catch {
          throw new InspectionError("inspection-malformed");
        }
      } else return { ok: false, reason: "inspection-unavailable" };
      return ownershipVerdict(normalized, rows, uid);
    } catch (error) {
      return { ok: false, reason: error instanceof InspectionError ? error.reason : "inspection-unavailable" };
    }
  };
  /**
   * @param {SocketEndpoint} peer
   * @param {number} [timeoutMs]
   * @returns {ListenerObservation}
   */
  const listeners = (peer, timeoutMs) => {
    try {
      /** @type {SocketEndpoint} */
      const target = { address: canonicalAddress(peer.address), port: peer.port };
      /** @type {ListeningSocket[]} */
      let rows;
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
    }
  };
}
const InspectionError = class extends Error {
  /** @type {InspectionReason} */
  reason;
  /** @param {InspectionReason} reason */
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
};
/**
 * @param {{ error?: Error; status: number | null; stderr: string; stdout: string; }} result
 * @returns {string}
 */
function checkedLsofOutput(result) {
  if (result.error) throw new InspectionError("code" in result.error && result.error.code === "ETIMEDOUT" ? "inspection-timeout" : "inspection-spawn-failed");
  if (result.status !== 0) throw new InspectionError("inspection-nonzero");
  if (result.stderr.trim()) throw new InspectionError("inspection-stderr");
  return result.stdout;
}
const DARWIN_LSOF = "/usr/sbin/lsof";
/** @type {ConnectionOwnership} */
const localConnectionOwnership = connectionOwnership({
  platform: process.platform,
  uid: () => process.getuid?.(),
  readTable: (path) => readFileSync(path, "utf8"),
  inspectDarwin: (peer, timeoutMs) => {
    const host = isIP(peer.address) === 6 ? `[${peer.address}]` : peer.address;
    const effectiveTimeout = timeoutMs === void 0 ? DARWIN_LSOF_DEFAULT_TIMEOUT_MS : Math.max(1, Math.min(DARWIN_LSOF_DEFAULT_TIMEOUT_MS, Math.trunc(timeoutMs)));
    const result = spawnSync(DARWIN_LSOF, ["-nP", `-iTCP@${host}:${String(peer.port)}`, "-sTCP:ESTABLISHED", "-Fpun"], { encoding: "utf8", timeout: effectiveTimeout, maxBuffer: 1024 * 1024 });
    return checkedLsofOutput(result);
  },
  listDarwinListeners: (port, timeoutMs) => {
    const effectiveTimeout = Math.max(1, Math.min(DARWIN_LSOF_DEFAULT_TIMEOUT_MS, Math.trunc(timeoutMs ?? DARWIN_LSOF_DEFAULT_TIMEOUT_MS)));
    const result = spawnSync(DARWIN_LSOF, ["-nP", `-iTCP:${String(port)}`, "-sTCP:LISTEN", "-Fpun"], { encoding: "utf8", timeout: effectiveTimeout, maxBuffer: 1024 * 1024 });
    return checkedLsofOutput(result);
  }
});
/** @type {ConnectionLocality} */
const localConnectionLocality = {
  isLocal(connection) {
    const peer = canonicalAddress(connection.peer.address);
    if (isLoopbackAddress(peer)) return true;
    const interfaces = Object.values(networkInterfaces()).flatMap((entries) => entries ?? []);
    if (interfaces.length === 0) throw new Error("Local interfaces unavailable");
    return interfaces.some((entry) => canonicalAddress(entry.address) === peer);
  }
};

// packages/daemon/src/adapters/verified-credential-fetch.ts
import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { connect, isIP as isIP2 } from "node:net";
import { connect as connectTls } from "node:tls";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

// packages/daemon/src/domain/active-occupant.ts
/**
 * @param {string} command
 * @returns {string}
 */
function setOff(command) {
  if (!command.includes("'")) return `'${command}'`;
  const longest = Math.max(0, ...(command.match(/`+/g) ?? []).map((run) => run.length));
  if (longest === 0) return `\`${command}\``;
  const fence = "`".repeat(longest + 1);
  return `${fence} ${command} ${fence}`;
}

// packages/daemon/src/domain/refusal-guidance.ts
/**
 * @param {unknown} body
 * @returns {boolean}
 */
function carriesGuidance(body) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const guidance = "what_to_do" in body ? body.what_to_do : void 0;
  return typeof guidance === "string" && guidance.trim() !== "";
}

// packages/daemon/src/domain/seat-identity/seat-credential.ts
const SEAT_CREDENTIAL_HEADER = "x-openrig-seat-credential";
const SEAT_CREDENTIAL_PREFIX = "orseat1_";
const SEAT_CREDENTIAL_BODY_LENGTH = 43;
const SEAT_CREDENTIAL_SHAPE = /^orseat1_[A-Za-z0-9_-]{43}$/;
const SeatCredential = class _SeatCredential {
  /** @type {string} */
  value;
  /** @param {string} value */
  constructor(value) {
    this.value = value;
  }
  /** From the random source's output (43 base64url characters). Throws on any other shape: a source that returns the wrong length is a bug. */
  /**
   * @param {string} body
   * @returns {SeatCredential}
   */
  static fromRandom(body) {
    if (body.length !== SEAT_CREDENTIAL_BODY_LENGTH || !/^[A-Za-z0-9_-]+$/.test(body)) throw new Error("seat credential source returned a malformed value");
    return new _SeatCredential(`${SEAT_CREDENTIAL_PREFIX}${body}`);
  }
  /** A presented value, or null when it is not a seat credential at all (wrong prefix, length or alphabet): such a value names no seat and is
   *  never looked up. */
  /**
   * @param {string | null | undefined} presented
   * @returns {SeatCredential | null}
   */
  static parse(presented) {
    const value = presented?.trim();
    return value && SEAT_CREDENTIAL_SHAPE.test(value) ? new _SeatCredential(value) : null;
  }
  /** The value itself, for the one place that needs it: the launch environment of the seat it was minted for, and the store's digest. */
  /** @returns {string} */
  reveal() {
    return this.value;
  }
  /** @returns {string} */
  toString() {
    return `${SEAT_CREDENTIAL_PREFIX}\u2026redacted`;
  }
  /** @returns {string} */
  toJSON() {
    return this.toString();
  }
};

// packages/daemon/src/adapters/peer-proof-http.ts
const PEER_PROOF_PATH = "/api/peer-proof";
const PEER_PROOF_UNKNOWN_KEY = "peer-proof-unknown-key";
/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
/**
 * @param {number} status
 * @param {unknown} body
 * @returns {PeerProofResponse}
 */
function decodePeerProofHttpResponse(status, body) {
  if (status === 404) return { kind: "route-absent" };
  if (status === 403 && isRecord(body) && body["error"] === PEER_PROOF_UNKNOWN_KEY) {
    return { kind: "unknown-credential" };
  }
  if (status === 200 && isRecord(body)) {
    return { kind: "answered", proof: body["proof"] };
  }
  return { kind: "rejected" };
}

// packages/daemon/src/domain/seat-identity/peer-proof.ts
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
const PEER_PROOF_LABEL = "openrig-peer-proof/1";
const NONCE_BYTES = 32;
const HEX_256 = /^[0-9a-f]{64}$/;
/**
 * @param {string} address
 * @returns {string}
 */
function plainPeerAddress(address) {
  return address.replace(/^::ffff:(?=\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$)/i, "");
}
const PeerProofNonce = class _PeerProofNonce {
  /** @type {string} */
  hex;
  /** @param {string} hex */
  constructor(hex) {
    this.hex = hex;
  }
  /**
   * @param {Uint8Array} bytes
   * @returns {PeerProofNonce}
   */
  static fromBytes(bytes) {
    if (bytes.length !== NONCE_BYTES) throw new Error("peer proof nonce must be 32 bytes");
    return new _PeerProofNonce(Buffer.from(bytes).toString("hex"));
  }
  /** A presented nonce, or null when it is not 64 lowercase hex characters. */
  /**
   * @param {unknown} presented
   * @returns {PeerProofNonce | null}
   */
  static parse(presented) {
    return typeof presented === "string" && HEX_256.test(presented) ? new _PeerProofNonce(presented) : null;
  }
};
const PeerProofKey = class _PeerProofKey {
  /** @type {Buffer} */
  key;
  /** @param {Buffer} key */
  constructor(key) {
    this.key = key;
  }
  /** The seat side: the credential it is about to send. */
  /**
   * @param {SeatCredential} credential
   * @returns {PeerProofKey}
   */
  static fromCredential(credential) {
    return new _PeerProofKey(createHash("sha256").update(credential.reveal()).digest());
  }
  /** The daemon side: the hex digest it stored when it minted the credential; null when the stored value is not one. */
  /**
   * @param {string} digestHex
   * @returns {PeerProofKey | null}
   */
  static fromStoredDigest(digestHex) {
    return HEX_256.test(digestHex) ? new _PeerProofKey(Buffer.from(digestHex, "hex")) : null;
  }
  /** The key's public name, sha256(K) as hex: what the client sends so the daemon can find K. */
  /** @returns {string} */
  name() {
    return createHash("sha256").update(this.key).digest("hex");
  }
  /** The daemon's answer for this nonce on this connection. */
  /**
   * @param {PeerProofNonce} nonce
   * @param {ConnectionEnds} ends
   * @returns {string}
   */
  answer(nonce, ends) {
    return createHmac("sha256", this.key).update(proofMessage(nonce, ends)).digest("hex");
  }
  /** Whether a presented answer is this key's answer for this nonce on this connection, compared in constant time. */
  /**
   * @param {PeerProofNonce} nonce
   * @param {ConnectionEnds} ends
   * @param {unknown} presented
   * @returns {boolean}
   */
  accepts(nonce, ends, presented) {
    if (typeof presented !== "string" || !HEX_256.test(presented)) return false;
    return timingSafeEqual(Buffer.from(this.answer(nonce, ends), "hex"), Buffer.from(presented, "hex"));
  }
  /** @returns {string} */
  toString() {
    return "PeerProofKey(\u2026redacted)";
  }
  /** @returns {string} */
  toJSON() {
    return this.toString();
  }
};
/**
 * @param {PeerProofNonce} nonce
 * @param {ConnectionEnds} ends
 * @returns {string}
 */
function proofMessage(nonce, ends) {
  /**
   * @param {ConnectionEnd} e
   * @returns {string}
   */
  const end = (e) => `${plainPeerAddress(e.address)}:${String(e.port)}`;
  return `${PEER_PROOF_LABEL}
nonce=${nonce.hex}
client=${end(ends.client)}
server=${end(ends.server)}`;
}
/**
 * @param {PeerProofKey} key
 * @param {PeerProofNonce} nonce
 * @returns {{ readonly key: string; readonly nonce: string; }}
 */
function peerProofRequest(key, nonce) {
  return { key: key.name(), nonce: nonce.hex };
}
/**
 * @param {Exclude<PeerProofVerdict, { kind: "proven" | "route-absent"; }>} verdict
 * @returns {WithheldReason}
 */
function peerProofWithheldReason(verdict) {
  if (verdict.kind === "unknown-credential") return "peer-proof-unknown-credential";
  if (verdict.kind === "failed") return "peer-proof-failed";
  return verdict.cause === "timeout" ? "peer-proof-timeout" : "peer-proof-connection-lost";
}
/**
 * @param {PeerProofResponse} response
 * @param {PeerProofKey} key
 * @param {PeerProofNonce} nonce
 * @param {ConnectionEnds} ends
 * @returns {PeerProofVerdict}
 */
function peerProofVerdict(response, key, nonce, ends) {
  if (response.kind === "route-absent") return { kind: "route-absent" };
  if (response.kind === "unknown-credential") return { kind: "unknown-credential" };
  if (response.kind !== "answered") return { kind: "failed" };
  return key.accepts(nonce, ends, response.proof) ? { kind: "proven" } : { kind: "failed" };
}

// packages/daemon/src/adapters/verified-credential-fetch.ts
const PEER_PROOF_ABSENT_TRUSTS_LOOPBACK = false;
const PEER_PROOF_BODY_LIMIT = 4 * 1024;
/** @type {WeakMap<Response, WithheldReason>} */
const withheldResponses = /* @__PURE__ */ new WeakMap();
/**
 * @param {Response} response
 * @returns {WithheldReason | undefined}
 */
function responseWithheldReason(response) {
  return withheldResponses.get(response);
}
/**
 * @param {typeof fetch} [fallback]
 * @param {ConnectionOwnership} [ownership]
 * @param {RedirectPolicy} [policy]
 * @param {number} [retryBudgetMs]
 * @returns {typeof fetch}
 */
function verifiedHomeFetch(fallback = fetch, ownership = localConnectionOwnership, policy, retryBudgetMs) {
  return credentialFetch(fallback, ownership, void 0, true, policy, retryBudgetMs);
}
/**
 * @param {typeof fetch} [fallback]
 * @param {ConnectionOwnership} [ownership]
 * @param {ConnectionLocality} [locality]
 * @param {RedirectPolicy} [policy]
 * @param {number} [retryBudgetMs]
 * @returns {typeof fetch}
 */
function verifiedLocalFetch(fallback = fetch, ownership = localConnectionOwnership, locality = localConnectionLocality, trustLoopback = false, policy, retryBudgetMs) {
  return credentialFetch(fallback, ownership, locality, trustLoopback, policy, retryBudgetMs);
}
/**
 * @param {typeof fetch} [transport]
 * @param {CredentialProtection} [protection]
 * @param {{ trustLoopback?: boolean; redirectPolicy?: RedirectPolicy | undefined; retryBudgetMs?: number | undefined; }} [options]
 * @returns {typeof fetch}
 */
function safeCredentialFetch(transport = globalThis.fetch, protection, options) {
  /**
   * @template T
   * @param {T} value
   * @returns {T | undefined}
   */
  const optionalField = (value) => value;
  const ownership = optionalField(protection?.ownership);
  if (protection && ownership && typeof ownership.ownedByCurrentUser === "function" && typeof protection.protectFetch === "function") {
    const protectedFetch = protection.protectFetch(transport, ownership);
    return options?.redirectPolicy ? redirectPolicyFetch(protectedFetch, options.redirectPolicy) : protectedFetch;
  }
  if (transport === globalThis.fetch) return verifiedLocalFetch(transport, localConnectionOwnership, localConnectionLocality, options?.trustLoopback, options?.redirectPolicy, options?.retryBudgetMs);
  return (input, init = {}) => {
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : void 0));
    if (headers.has("authorization") || headers.has(SEAT_CREDENTIAL_HEADER)) return Promise.reject(unverifiedConnection());
    return options?.redirectPolicy ? redirectPolicyFetch(transport, options.redirectPolicy)(input, init) : transport(input, init);
  };
}
/**
 * @param {OwnershipRetryTiming | undefined} timing
 * @returns {string}
 */
function attemptsDetail(timing) {
  if (!timing) return "";
  const counts = timing.reasonCounts ? Object.entries(timing.reasonCounts).map(([reason, n]) => `${reason} ${String(n)}`).join(", ") : "";
  const listener = timing.listener === void 0 ? "" : timing.listener.kind === "unavailable" ? `; listening socket owner unavailable (${timing.listener.reason})` : timing.listener.listeners.length === 0 ? "; no listening socket found on that port" : `; listening socket: ${timing.listener.listeners.map((l) => `${l.address}:${String(l.port)} uid ${String(l.uid)}${l.pid === void 0 ? "" : ` pid ${String(l.pid)}`}`).join(", ")}`;
  return `${counts ? `; attempts by reason: ${counts}` : ""}${listener}`;
}
/**
 * @param {WithheldReason} reason
 * @returns {string}
 */
function withheldNextStep(reason) {
  if (reason === "ambiguous-socket") {
    return "The connection matched more than one socket on every check, so its owner stayed ambiguous: list the established sockets on the daemon's port (Linux: ss -tnpe; macOS: lsof -nP -iTCP -sTCP:ESTABLISHED), stop any second process holding the same connection, then repeat the command.";
  }
  if (reason === "peer-proof-failed" || reason === "peer-proof-unknown-credential") {
    return `Check which daemon serves that address with ${setOff("rig daemon status")}; if this seat's credential was revoked, it cannot act until its occupant is replaced: from a shell without this seat's credential (the operator's), run ${setOff('rig seat launch <seat> --fresh --stop --reason "<why>"')}, which starts a fresh occupant with a new credential.`;
  }
  if (reason === "no-matching-socket" || reason === "inspection-timeout" || isUnfinishedPeerProof(reason)) {
    return `Repeat the command; if it fails again, check that the daemon is responsive with ${setOff("rig daemon status")} and look in its log for a stall at that time.`;
  }
  return "Check the daemon's ownership, its seat credential and local socket inspection permissions.";
}
const PeerUidUnverifiedError = class extends Error {
  /** @type {WithheldReason} */
  reason;
  /** @type {string | undefined} */
  source;
  /** @readonly */
  code = "ERR_CREDENTIAL_OWNER_UNVERIFIED";
  /** @type {number | undefined} */
  attempts;
  /** @type {number | undefined} */
  elapsedMs;
  /** @type {number | undefined} */
  budgetMs;
  /** workspaces-0xcq: the attempts by reason, and on a no-matching-socket expiry the listening socket's owner (diagnostic only). */
  /** @type {Readonly<Partial<Record<WithheldReason, number>>> | undefined} */
  reasonCounts;
  /** @type {ListenerObservation | undefined} */
  listener;
  /** workspaces-clkz / workspaces-ng4h: why it was withheld, where the credential came from, and how long verification tried. */
  /**
   * @param {string} origin
   * @param {WithheldReason} [reason]
   * @param {string} [source]
   * @param {OwnershipRetryTiming} [timing]
   */
  constructor(origin, afterRedirect = false, reason = "inspection-unavailable", source, timing) {
    const tried = timing ? `; tried ${String(timing.attempts)} attempt${timing.attempts === 1 ? "" : "s"} over ${String(timing.elapsedMs)}ms (budget ${String(timing.budgetMs)}ms)` : "";
    const detail = `${reason}${source ? `; source: ${source}` : ""}${tried}${attemptsDetail(timing)}`;
    const redirect = afterRedirect ? " An earlier redirect request reached a server; check its outcome before repeating the command." : "";
    const message = isUnfinishedPeerProof(reason) ? `The daemon at ${origin} ${reason === "peer-proof-timeout" ? "did not finish proving its identity in time" : "lost the connection before it finished proving its identity"} (${detail}); it may be busy or restarting. The credential and request were not sent.${redirect} ${withheldNextStep(reason)}` : reason === "peer-proof-failed" || reason === "peer-proof-unknown-credential" ? `The peer at ${origin} did not prove that it is the daemon that issued this seat's credential (${detail}): it may be another OpenRig instance on that address, or the credential was revoked. The credential and request were not sent.${redirect} ${withheldNextStep(reason)}` : reason === "no-matching-socket" && timing ? `The daemon at ${origin} did not accept this connection within ${String(Math.round(timing.elapsedMs / 100) / 10)} s (it may be busy); nothing was sent (${detail}).${redirect} ${withheldNextStep(reason)}` : reason === "inspection-timeout" && timing ? `The socket inspection timed out, so it could not be verified that the daemon at ${origin} runs as this user (${detail}); the credential and request were not sent on this connection.${redirect} ${withheldNextStep(reason)}` : `Could not verify that the daemon at ${origin} runs as this user (${detail}), so the credential and request were not sent on this connection.${redirect} ${withheldNextStep(reason)}`;
    super(message);
    this.reason = reason;
    this.source = source;
    this.name = "PeerUidUnverifiedError";
    if (timing) {
      this.attempts = timing.attempts;
      this.elapsedMs = timing.elapsedMs;
      this.budgetMs = timing.budgetMs;
      if (timing.reasonCounts) this.reasonCounts = timing.reasonCounts;
      if (timing.listener) this.listener = timing.listener;
    }
  }
};
/**
 * @param {WithheldReason} [reason]
 * @param {OwnershipRetryTiming} [timing]
 * @returns {PeerUidUnverifiedError}
 */
function unverifiedConnection(origin = "the requested destination", reason = "inspection-unavailable", timing) {
  return new PeerUidUnverifiedError(origin, false, reason, void 0, timing);
}
/**
 * @param {Response} response
 * @returns {Promise<boolean>}
 */
async function refusesWithheldCredential(response) {
  if (response.status === 401) return true;
  if (response.status !== 403) return false;
  /** @type {unknown} */
  const body = await response.clone().json().catch(() => null);
  return typeof body === "object" && body !== null && "error" in body && body.error === "seat_credential_required";
}
const GUIDANCE_INSPECTION_LIMIT = 64 * 1024;
/** @type {RedirectPolicy} */
const guidedRedirectPolicy = {
  async stopAt(response) {
    /** @type {Response} */
    let clone;
    try {
      clone = response.clone();
    } catch {
      return false;
    }
    if (!clone.body) return false;
    const reader = clone.body.getReader();
    /** @type {Uint8Array[]} */
    const chunks = [];
    let size = 0;
    try {
      for (; ; ) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > GUIDANCE_INSPECTION_LIMIT) {
          /** @returns {void} */
          const ignoreReaderCancelError = () => void 0;
          void reader.cancel().catch(ignoreReaderCancelError);
          return false;
        }
        chunks.push(value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return carriesGuidance(JSON.parse(new TextDecoder().decode(bytes)));
    } catch {
      return false;
    } finally {
      reader.releaseLock();
    }
  }
};
/**
 * @param {string | URL | Request} input
 * @param {RequestInit} init
 * @returns {RequestInit["headers"]}
 */
function requestHeaderSource(input, init) {
  return init.headers ?? (input instanceof Request ? input.headers : void 0);
}
/**
 * @param {typeof fetch} transport
 * @param {RedirectPolicy} policy
 * @returns {typeof fetch}
 */
function redirectPolicyFetch(transport, policy) {
  return async (input, init = {}) => {
    if (input instanceof Request && input.body !== null && init.body === void 0) throw new TypeError("A protected Request body must be supplied explicitly");
    const source = requestHeaderSource(input, init);
    let firstHop = true;
    return followRedirects(input, init, (url, options, headers) => {
      const hopInput = firstHop ? input : url;
      const hopHeaders = firstHop && source !== void 0 ? source : headers;
      firstHop = false;
      return transport(hopInput, { ...options, headers: hopHeaders, redirect: "manual" });
    }, transport, new Headers(source), policy);
  };
}
/**
 * @param {typeof fetch} fallback
 * @param {ConnectionOwnership} ownership
 * @param {ConnectionLocality} [locality]
 * @param {RedirectPolicy} [policy]
 * @param {number} [retryBudgetMs]
 * @returns {typeof fetch}
 */
function credentialFetch(fallback, ownership, locality, trustLoopback = false, policy, retryBudgetMs) {
  return async (input, init = {}) => {
    const initialUrl = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const headers = new Headers(requestHeaderSource(input, init));
    if (!headers.has("authorization") && !headers.has(SEAT_CREDENTIAL_HEADER)) {
      return policy ? redirectPolicyFetch(fallback, policy)(input, init) : fallback(input, init);
    }
    if (input instanceof Request && input.body !== null && init.body === void 0) throw new TypeError("A protected Request body must be supplied explicitly");
    return followRedirects(input, init, (url, options, hopHeaders) => connectedFetch(url, options, hopHeaders, ownership, locality, trustLoopback, retryBudgetMs), fallback, headers, policy, true, initialUrl);
  };
}
/**
 * @param {string | URL | Request} input
 * @param {RequestInit} init
 * @param {RedirectHop} hop
 * @param {typeof fetch} fallback
 * @param {Headers} headers
 * @param {RedirectPolicy} [policy]
 * @param {URL} [initialUrl]
 * @returns {Promise<Response>}
 */
async function followRedirects(input, init, hop, fallback, headers, policy, credentialed = false, initialUrl) {
  let url = initialUrl ?? new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  const signal = init.signal ?? (input instanceof Request ? input.signal : void 0);
  /** @type {RequestInit} */
  let options = { ...init, method: (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase() };
  if (signal === void 0) delete options.signal;
  else options.signal = signal;
  const redirect = init.redirect ?? (input instanceof Request ? input.redirect : "follow");
  let stripped = false;
  for (let redirects = 0; ; redirects++) {
    /** @type {Response} */
    let response;
    try {
      response = stripped ? await fallback(url, { ...options, headers, redirect: "manual" }) : await hop(url, options, new Headers(headers));
    } catch (error) {
      if (redirects > 0 && typeof error === "object" && error !== null && "code" in error && error.code === "ERR_CREDENTIAL_OWNER_UNVERIFIED") {
        throw Object.assign(
          new Error("Credential destination ownership could not be verified after redirect. An earlier redirect request reached a server; check its outcome before repeating the command.", { cause: error }),
          { code: "ERR_CREDENTIAL_REDIRECT_UNKNOWN" }
        );
      }
      throw error;
    }
    if (stripped && await refusesWithheldCredential(response)) withheldResponses.set(response, "cross-origin-redirect");
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    if (!location || redirect === "manual") return response;
    if (redirect === "error" || redirects >= 20) {
      await response.body?.cancel();
      throw new TypeError("fetch failed: redirect refused");
    }
    if (policy && await policy.stopAt(response)) return response;
    const next = new URL(location, url);
    if (next.origin !== url.origin) {
      for (const name of ["authorization", "proxy-authorization", "cookie", SEAT_CREDENTIAL_HEADER]) headers.delete(name);
    }
    if (response.status === 303 && options.method !== "HEAD" || (response.status === 301 || response.status === 302) && options.method === "POST") {
      options = { ...options, method: "GET" };
      delete options.body;
      for (const name of ["content-encoding", "content-language", "content-location", "content-type", "content-length"]) headers.delete(name);
    }
    await response.body?.cancel();
    url = next;
    if (credentialed && !headers.has("authorization") && !headers.has(SEAT_CREDENTIAL_HEADER)) {
      if (!policy) {
        const result = await fallback(url, { ...options, headers });
        if (await refusesWithheldCredential(result)) withheldResponses.set(result, "cross-origin-redirect");
        return result;
      }
      stripped = true;
    }
  }
}
/**
 * @param {Socket} socket
 * @param {string} host
 * @param {ConnectionOwnership} ownership
 * @param {ConnectionLocality | undefined} locality
 * @param {boolean} trustLoopback
 * @param {number} [timeoutMs]
 * @returns {{ verified: boolean; reason: WithheldReason; }}
 */
function checkSocketOwnership(socket, host, ownership, locality, trustLoopback, timeoutMs) {
  const localAddress = socket.localAddress, localPort = socket.localPort;
  const remoteAddress = socket.remoteAddress, remotePort = socket.remotePort;
  if (!localAddress || !localPort || !remoteAddress || !remotePort) {
    return { verified: false, reason: "socket-coordinates-missing" };
  }
  try {
    const connection = { local: { address: localAddress, port: localPort }, peer: { address: remoteAddress, port: remotePort } };
    if (trustLoopback && isLoopbackAddress(host) && isLoopbackAddress(remoteAddress)) return { verified: true, reason: "socket-coordinates-missing" };
    if (locality && !locality.isLocal(connection)) return { verified: true, reason: "socket-coordinates-missing" };
    if (ownership.ownedByCurrentUser(connection, timeoutMs)) return { verified: true, reason: "socket-coordinates-missing" };
    if (typeof ownership.lastInspection === "function") {
      const recorded = ownership.lastInspection(connection);
      if (recorded) return recorded.ok ? { verified: true, reason: "socket-coordinates-missing" } : { verified: false, reason: recorded.reason };
      return { verified: false, reason: "inspection-unavailable" };
    }
    const result = ownership.inspect?.(connection, timeoutMs);
    if (result?.ok) return { verified: true, reason: "socket-coordinates-missing" };
    return { verified: false, reason: result ? result.reason : "inspection-unavailable" };
  } catch {
    return { verified: false, reason: "inspection-unavailable" };
  }
}
/**
 * @param {URL} url
 * @param {RequestInit} init
 * @param {Headers} headers
 * @param {ConnectionOwnership} ownership
 * @param {ConnectionLocality} [locality]
 * @param {number} [retryBudgetMs]
 * @returns {Promise<Response>}
 */
function connectedFetch(url, init, headers, ownership, locality, trustLoopback = false, retryBudgetMs) {
  return new Promise((resolve, reject) => {
    const signal = init.signal ?? void 0;
    /** @returns {Error} */
    const abortError = () => signal?.reason instanceof Error ? signal.reason : Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      reject(new TypeError("Unsupported protocol"));
      return;
    }
    const body = init.body === void 0 || init.body === null ? void 0 : typeof init.body === "string" ? Buffer.from(init.body) : init.body instanceof Uint8Array ? Buffer.from(init.body) : null;
    if (body === null) {
      reject(new TypeError("verifiedHomeFetch carries a string or byte body only"));
      return;
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    const socket = connect({ host, port });
    /** @type {http.ClientRequest | undefined} */
    let request;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let retryTimer;
    /** @returns {void} */
    const abort = () => {
      if (retryTimer !== void 0) {
        clearTimeout(retryTimer);
        retryTimer = void 0;
      }
      socket.destroy();
      request?.destroy();
      reject(abortError());
    };
    signal?.addEventListener("abort", abort, { once: true });
    let proving = false;
    /**
     * @param {Error} error
     * @returns {void}
     */
    const connectionFailed = (error) => {
      if (!proving) reject(error);
    };
    socket.once("error", (cause) => {
      connectionFailed(new TypeError("fetch failed", { cause }));
    });
    socket.once("connect", () => {
      /**
       * @param {boolean} verified
       * @param {WithheldReason} reason
       * @param {OwnershipRetryTiming} [timing]
       * @param {ProofConnection} [proven]
       * @returns {void}
       */
      const finish = (verified, reason, timing, proven) => {
        if (signal?.aborted) {
          abort();
          return;
        }
        if (socket.destroyed) {
          reject(new TypeError("fetch failed"));
          return;
        }
        if (!verified && locality) {
          socket.destroy();
          signal?.removeEventListener("abort", abort);
          reject(unverifiedConnection(void 0, reason, timing));
          return;
        }
        if (!verified && (init.method ?? "GET") !== "GET" && (init.method ?? "GET") !== "HEAD") {
          socket.destroy();
          signal?.removeEventListener("abort", abort);
          reject(unverifiedConnection(url.origin, reason, timing));
          return;
        }
        if (!verified) {
          headers.delete("authorization");
          headers.delete(SEAT_CREDENTIAL_HEADER);
        }
        /**
         * @param {Socket} connected
         * @param {http.Agent} [held]
         * @returns {void}
         */
        const send = (connected, held) => {
          if (signal?.aborted) {
            abort();
            return;
          }
          if (connected.destroyed) {
            reject(new TypeError("fetch failed"));
            return;
          }
          const agent = held ?? (url.protocol === "https:" ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false }));
          if (!held) agent.createConnection = () => connected;
          request = (url.protocol === "https:" ? https : http).request(url, { method: init.method ?? "GET", headers: Object.fromEntries(headers.entries()), agent }, (response) => {
            if (held) response.once("close", () => {
              held.destroy();
            });
            const out = new Headers();
            for (const [key, value] of Object.entries(response.headers)) {
              if (Array.isArray(value)) for (const item of value) out.append(key, item);
              else if (value !== void 0) out.append(key, value);
            }
            const status = response.statusCode ?? 0;
            const empty = status === 204 || status === 205 || status === 304 || (init.method ?? "GET") === "HEAD";
            if (empty) response.resume();
            signal?.removeEventListener("abort", abort);
            signal?.addEventListener("abort", () => response.destroy(abortError()), { once: true });
            const encoding = response.headers["content-encoding"]?.trim().toLowerCase();
            const decoder = encoding === "gzip" || encoding === "x-gzip" ? createGunzip() : encoding === "deflate" ? createInflate() : encoding === "br" ? createBrotliDecompress() : null;
            /** @type {unknown} */
            const responseBody = empty ? null : Readable.toWeb(decoder ? response.pipe(decoder) : response);
            if (responseBody !== null && !(responseBody instanceof ReadableStream)) {
              response.destroy();
              reject(new TypeError("fetch failed", { cause: new Error("The response body is not a web stream") }));
              return;
            }
            resolve(new Response(responseBody, { status, statusText: response.statusMessage ?? "", headers: out }));
          });
          request.once("error", (cause) => {
            reject(new TypeError("fetch failed", { cause }));
          });
          request.end(body);
        };
        if (proven) send(proven.connected, proven.agent);
        else establish(url, host, socket, reject, send);
      };
      /**
       * @param {boolean} trust
       * @param {ProofConnection} [proven]
       * @returns {void}
       */
      const verifyOwner = (trust, proven) => {
        verifyOwnershipWithinBudget(socket, host, ownership, locality, trust, retryBudgetMs, {
          aborted: () => signal?.aborted === true,
          onAbort: abort,
          onSocketGone: () => {
            reject(new TypeError("fetch failed"));
          },
          setRetryTimer: (timer) => {
            retryTimer = timer;
          },
          done: (verified, reason, timing) => {
            finish(verified, reason, timing, proven);
          }
        });
      };
      const credential = SeatCredential.parse(headers.get(SEAT_CREDENTIAL_HEADER));
      if (!credential) {
        verifyOwner(trustLoopback);
        return;
      }
      establish(url, host, socket, connectionFailed, (connected) => {
        const proof = proofConnection(url, connected);
        proving = true;
        requestPeerProof(proof, url, socket, PeerProofKey.fromCredential(credential), normalizeOwnershipRetryBudgetMs(retryBudgetMs), (verdict) => {
          proving = false;
          if (signal?.aborted) {
            proof.agent.destroy();
            abort();
            return;
          }
          if (verdict.kind === "proven") {
            finish(true, "socket-coordinates-missing", void 0, proof);
            return;
          }
          if (verdict.kind === "route-absent") {
            verifyOwner(PEER_PROOF_ABSENT_TRUSTS_LOOPBACK, proof);
            return;
          }
          proof.agent.destroy();
          socket.destroy();
          signal?.removeEventListener("abort", abort);
          reject(unverifiedConnection(url.origin, peerProofWithheldReason(verdict)));
        });
      });
    });
  });
}
/**
 * @param {URL} url
 * @param {string} host
 * @param {Socket} socket
 * @param {(error: Error) => void} reject
 * @param {(connected: Socket) => void} then
 * @returns {void}
 */
function establish(url, host, socket, reject, then) {
  if (url.protocol !== "https:") {
    then(socket);
    return;
  }
  const secure = connectTls({ socket, ...isIP2(host) ? {} : { servername: host } });
  secure.once("error", (cause) => {
    reject(new TypeError("fetch failed", { cause }));
  });
  secure.once("secureConnect", () => {
    then(secure);
  });
}
/**
 * @param {URL} url
 * @param {Socket} connected
 * @returns {ProofConnection}
 */
function proofConnection(url, connected) {
  const options = { keepAlive: true, maxSockets: 1 };
  const agent = url.protocol === "https:" ? new https.Agent(options) : new http.Agent(options);
  let given = false;
  agent.createConnection = (_options, oncreate) => {
    if (given) {
      oncreate?.(new Error("the proven connection closed"), connected);
      return void 0;
    }
    given = true;
    return connected;
  };
  return { connected, agent };
}
/**
 * @param {Error & { code?: unknown; }} error
 * @returns {PeerProofVerdict}
 */
function proofRequestFailure(error) {
  return typeof error.code === "string" && error.code.startsWith("HPE_") ? { kind: "failed" } : { kind: "unanswered", cause: "connection-lost" };
}
/**
 * @param {ProofConnection} proof
 * @param {URL} url
 * @param {Socket} socket
 * @param {PeerProofKey} key
 * @param {number} deadlineMs
 * @param {(verdict: PeerProofVerdict) => void} done
 * @returns {void}
 */
function requestPeerProof(proof, url, socket, key, deadlineMs, done) {
  const { localAddress, localPort, remoteAddress, remotePort } = socket;
  if (!localAddress || !localPort || !remoteAddress || !remotePort) {
    done({ kind: "unanswered", cause: "connection-lost" });
    return;
  }
  let settled = false;
  /**
   * @param {PeerProofVerdict} verdict
   * @returns {void}
   */
  const settle = (verdict) => {
    if (!settled) {
      settled = true;
      clearTimeout(deadline);
      done(verdict);
    }
  };
  const deadline = setTimeout(() => {
    settle({ kind: "unanswered", cause: "timeout" });
  }, deadlineMs);
  const ends = { client: { address: localAddress, port: localPort }, server: { address: remoteAddress, port: remotePort } };
  const nonce = PeerProofNonce.fromBytes(randomBytes(32));
  const body = JSON.stringify(peerProofRequest(key, nonce));
  const request = (url.protocol === "https:" ? https : http).request(new URL(PEER_PROOF_PATH, url), {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
    agent: proof.agent
  }, (response) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    response.on("data", /** @param {Buffer} chunk */ (chunk) => {
      size += chunk.length;
      if (size > PEER_PROOF_BODY_LIMIT) {
        response.destroy();
        settle({ kind: "failed" });
        return;
      }
      chunks.push(chunk);
    });
    response.once("error", (error) => {
      settle(proofRequestFailure(error));
    });
    response.once("end", () => {
      /** @type {unknown} */
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        parsed = null;
      }
      settle(peerProofVerdict(decodePeerProofHttpResponse(response.statusCode ?? 0, parsed), key, nonce, ends));
    });
  });
  request.once("error", (error) => {
    settle(proofRequestFailure(error));
  });
  request.end(body);
}
/**
 * @param {Readonly<Partial<Record<WithheldReason, number>>>} counts
 * @param {WithheldReason} finalReason
 * @returns {WithheldReason}
 */
function dominantReason(counts, finalReason) {
  /** @type {readonly (number | undefined)[]} */
  const values = Object.values(counts);
  const most = Math.max(0, ...values.map((n) => n ?? 0));
  if (most === 0) return finalReason;
  if ((counts["no-matching-socket"] ?? 0) === most) return "no-matching-socket";
  if ((counts[finalReason] ?? 0) === most) return finalReason;
  return TRANSIENT_REASONS.find((reason) => (counts[reason] ?? 0) === most) ?? finalReason;
}
/** @type {readonly WithheldReason[]} */
const TRANSIENT_REASONS = ["no-matching-socket", "inspection-timeout", "ambiguous-socket"];
const PROBE_CONNECT_TIMEOUT_MS = 1e4;
const LISTENER_LOOKUP_TIMEOUT_MS = 1e3;
/**
 * @param {Socket} socket
 * @param {string} host
 * @param {ConnectionOwnership} ownership
 * @param {ConnectionLocality | undefined} locality
 * @param {boolean} trustLoopback
 * @param {number | undefined} retryBudgetMs
 * @param {OwnershipVerificationHooks} hooks
 * @returns {void}
 */
function verifyOwnershipWithinBudget(socket, host, ownership, locality, trustLoopback, retryBudgetMs, hooks) {
  const budgetMs = normalizeOwnershipRetryBudgetMs(retryBudgetMs);
  const startedAt = Date.now();
  let attempts = 0;
  /** @type {WithheldReason} */
  let lastReason = "no-matching-socket";
  /** @type {Partial<Record<WithheldReason, number>>} */
  const reasonCounts = {};
  /**
   * @param {WithheldReason} finalReason
   * @returns {void}
   */
  const finishUnverified = (finalReason) => {
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    const reason = isTransientOwnershipReason(finalReason) ? dominantReason(reasonCounts, finalReason) : finalReason;
    /** @type {ListenerObservation | undefined} */
    let listener;
    if ((reasonCounts["no-matching-socket"] ?? 0) > 0 && typeof ownership.listeners === "function" && socket.remoteAddress && socket.remotePort) {
      try {
        listener = ownership.listeners({ address: socket.remoteAddress, port: socket.remotePort }, LISTENER_LOOKUP_TIMEOUT_MS);
      } catch {
        listener = { kind: "unavailable", reason: "listener-lookup-failed" };
      }
    }
    hooks.done(false, reason, { attempts, elapsedMs, budgetMs, reasonCounts: { ...reasonCounts }, ...listener ? { listener } : {} });
  };
  /**
   * @param {number} attempt
   * @returns {void}
   */
  const verify = (attempt) => {
    hooks.setRetryTimer(void 0);
    if (hooks.aborted()) {
      hooks.onAbort();
      return;
    }
    if (socket.destroyed) {
      hooks.onSocketGone();
      return;
    }
    const remainingMs = remainingInspectionTimeoutMs(Date.now() - startedAt, budgetMs);
    if (attempt > 0 && remainingMs <= 0) {
      finishUnverified(lastReason);
      return;
    }
    attempts++;
    const { verified, reason } = checkSocketOwnership(socket, host, ownership, locality, trustLoopback, remainingMs);
    if (verified) {
      hooks.done(true, reason);
      return;
    }
    lastReason = reason;
    reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1;
    if (isTransientOwnershipReason(reason)) {
      const delayMs = nextNoMatchingSocketRetryDelayMs(attempt, Date.now() - startedAt, budgetMs);
      if (delayMs !== null) {
        const timer = setTimeout(() => {
          verify(attempt + 1);
        }, delayMs);
        timer.unref();
        hooks.setRetryTimer(timer);
        return;
      }
    }
    finishUnverified(reason);
  };
  verify(0);
}
/**
 * @param {string | URL} target
 * @param {ConnectionOwnership} [ownership]
 * @param {number} [retryBudgetMs]
 * @param {{ connectTimeoutMs?: number; open?: (host: string, port: number) => Socket; }} [connection]
 * @returns {Promise<void>}
 */
function verifyDaemonOwner(target, ownership = localConnectionOwnership, retryBudgetMs, trustLoopback = true, connection = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(target);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      reject(new TypeError("Unsupported protocol"));
      return;
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    const socket = (connection.open ?? ((h, p) => connect({ host: h, port: p })))(host, port);
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let retryTimer;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let connectTimer = setTimeout(() => {
      close();
      reject(new TypeError("fetch failed", { cause: Object.assign(new Error(`connect timed out after ${String(connection.connectTimeoutMs ?? PROBE_CONNECT_TIMEOUT_MS)}ms`), { code: "UND_ERR_CONNECT_TIMEOUT" }) }));
    }, connection.connectTimeoutMs ?? PROBE_CONNECT_TIMEOUT_MS);
    connectTimer.unref();
    /** @returns {void} */
    const close = () => {
      if (connectTimer !== void 0) {
        clearTimeout(connectTimer);
        connectTimer = void 0;
      }
      if (retryTimer !== void 0) {
        clearTimeout(retryTimer);
        retryTimer = void 0;
      }
      socket.destroy();
    };
    socket.once("error", (cause) => {
      close();
      reject(new TypeError("fetch failed", { cause }));
    });
    socket.once("connect", () => {
      if (connectTimer !== void 0) {
        clearTimeout(connectTimer);
        connectTimer = void 0;
      }
      verifyOwnershipWithinBudget(socket, host, ownership, void 0, trustLoopback, retryBudgetMs, {
        aborted: () => false,
        /** @returns {void} */
        onAbort: () => void 0,
        onSocketGone: () => {
          close();
          reject(new TypeError("fetch failed"));
        },
        setRetryTimer: (timer) => {
          retryTimer = timer;
        },
        done: (verified, reason, timing) => {
          close();
          if (verified) resolve();
          else reject(new PeerUidUnverifiedError(url.origin, false, reason, void 0, timing));
        }
      });
    });
  });
}
export {
  DARWIN_LSOF,
  DARWIN_LSOF_DEFAULT_TIMEOUT_MS,
  NO_MATCHING_SOCKET_INITIAL_DELAY_MS,
  NO_MATCHING_SOCKET_MAX_DELAY_MS,
  NO_MATCHING_SOCKET_RETRY_BUDGET_MS,
  OWNER_VERIFICATION_HTTP_HEADROOM_MS,
  OWNER_VERIFICATION_RETRY_BUDGET_MS,
  PROBE_CONNECT_TIMEOUT_MS,
  PeerUidUnverifiedError,
  canonicalAddress,
  carriesGuidance,
  checkedLsofOutput,
  connectionOwnership,
  dominantReason,
  guidedRedirectPolicy,
  isTransientOwnershipReason,
  isUnfinishedPeerProof,
  listenersFor,
  localConnectionLocality,
  localConnectionOwnership,
  lsofEstablished,
  lsofListening,
  nextNoMatchingSocketRetryDelayMs,
  normalizeOwnershipRetryBudgetMs,
  ownerVerificationBudgetForClientTimeout,
  ownershipVerdict,
  procEstablished,
  procListening,
  redirectPolicyFetch,
  remainingInspectionTimeoutMs,
  requiresCredentialProtection,
  responseWithheldReason,
  safeCredentialFetch,
  serverOwnedByUser,
  verifiedHomeFetch,
  verifiedLocalFetch,
  verifyDaemonOwner
};
