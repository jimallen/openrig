// workspaces-0xcq part 2 (build-arch ruling, 2026-12-11): when the owner check gives up, the refusal must say what happened.
// On stu one rig send failed after 15 attempts in 10 s with no-matching-socket: the scans were fast (about 135 ms each) and none
// listed the daemon's end of the connection. The error said only "could not verify ... runs as this user". On a no-matching-socket
// expiry it now says the daemon did not accept the connection within the time it waited, how many attempts ended for each reason,
// and who holds the listening socket on that port: a diagnostic only, never a reason to send. Every other refusal is unchanged.
// Listeners bind loopback (test-listen-loopback-census); verifiedLocalFetch with loopback trust off makes the ownership port decide.
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { dominantReason, PeerUidUnverifiedError, verifiedLocalFetch } from "../src/adapters/verified-credential-fetch.js";
import { connectionOwnership, lsofListening, procListening } from "../src/adapters/connection-ownership.js";
import { listenersFor } from "../src/domain/connection-ownership.js";
import type { ConnectionOwnership, InspectionResult, ListenerObservation } from "../src/domain/connection-ownership.js";
import { SEAT_CREDENTIAL_HEADER } from "../src/domain/seat-identity/seat-credential.js";
import { must } from "./helpers/must.js";

/** The port a listening server bound, without a cast. */
function portOf(server: http.Server): number {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the server is not listening on a TCP port");
  return address.port;
}

const servers: http.Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => { r(undefined); })))); });

async function daemon(): Promise<{ base: string; requests: number[] }> {
  const requests: number[] = [];
  const server = http.createServer((_req, res) => { requests.push(Date.now()); res.end("ok"); });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => { r(); }));
  return { base: `http://127.0.0.1:${String(portOf(server))}`, requests };
}

type Listeners = (peer: { address: string; port: number }, timeoutMs?: number) => ListenerObservation;
/** An ownership port whose every inspection ends with `result`; `listeners`, when given, is its diagnostic lookup. */
function owner(result: InspectionResult, listeners?: Listeners): ConnectionOwnership & { calls: number; listenerCalls: number } {
  const o = {
    calls: 0, listenerCalls: 0,
    ownedByCurrentUser: () => { o.calls++; return result.ok; },
    inspect: () => result,
    ...(listeners ? { listeners: (peer: { address: string; port: number }, t?: number) => { o.listenerCalls++; return listeners(peer, t); } } : {}),
  };
  return o;
}

async function refusal(base: string, ownership: ConnectionOwnership, budgetMs = 400): Promise<PeerUidUnverifiedError> {
  const guarded = verifiedLocalFetch(fetch, ownership, { isLocal: () => true }, false, undefined, budgetMs);
  const outcome = await guarded(`${base}/api/messages`, { method: "POST", headers: { [SEAT_CREDENTIAL_HEADER]: "probe" }, body: "{}" })
    .then(() => null, (e: unknown) => e);
  if (!(outcome instanceof PeerUidUnverifiedError)) throw new Error(`expected an owner refusal, got ${String(outcome)}`);
  return outcome;
}

function attemptCount(error: PeerUidUnverifiedError): number {
  if (error.attempts === undefined) throw new Error("expected refusal timing to include an attempt count");
  return error.attempts;
}

describe("workspaces-0xcq: a no-matching-socket expiry names what happened", () => {
  it("says the daemon did not accept the connection in time, counts the attempts by reason, and names the listener's owner", async () => {
    const d = await daemon();
    const o = owner({ ok: false, reason: "no-matching-socket" }, () => ({ kind: "observed", listeners: [{ address: "127.0.0.1", port: 7433, uid: 501, pid: 75987 }] }));
    const e = await refusal(d.base, o);
    expect(e.code).toBe("ERR_CREDENTIAL_OWNER_UNVERIFIED");
    expect(e.reason).toBe("no-matching-socket");
    expect(e.message).toMatch(/did not accept this connection within \d+(\.\d+)? s \(it may be busy\); nothing was sent/);
    expect(e.message).toMatch(new RegExp(`tried ${String(attemptCount(e))} attempts over \\d+ms \\(budget 400ms\\)`));
    expect(e.message).toContain(`no-matching-socket ${String(attemptCount(e))}`);
    expect(e.message).toContain("uid 501");
    expect(e.message).toContain("pid 75987");
    expect(e.reasonCounts).toEqual({ "no-matching-socket": e.attempts });
    expect(e.listener).toEqual({ kind: "observed", listeners: [{ address: "127.0.0.1", port: 7433, uid: 501, pid: 75987 }] });
    expect(o.listenerCalls).toBe(1);
    expect(d.requests).toEqual([]);  // still fails closed: nothing reached the daemon
  });

  it("names a timed-out inspection as such, not as a missing socket", async () => {
    const d = await daemon();
    const e = await refusal(d.base, owner({ ok: false, reason: "inspection-timeout" }));
    expect(e.reason).toBe("inspection-timeout");
    expect(e.message).toMatch(/socket inspection timed out/);
    expect(e.message).toContain(`inspection-timeout ${String(attemptCount(e))}`);
    expect(d.requests).toEqual([]);
  });

  it("without a listener lookup, or when the lookup fails, still refuses and says the owner could not be read", async () => {
    const d = await daemon();
    const plain = await refusal(d.base, owner({ ok: false, reason: "no-matching-socket" }));
    expect(plain.message).toMatch(/did not accept this connection within/);
    expect(plain.listener).toBeUndefined();
    const broken = owner({ ok: false, reason: "no-matching-socket" }, () => { throw new Error("lsof exploded"); });
    const e = await refusal(d.base, broken);
    expect(e.reason).toBe("no-matching-socket");
    expect(e.message).toContain("listening socket owner unavailable");
    expect(d.requests).toEqual([]);
  });

  it("leaves an immediate refusal (uid-mismatch) as it was, and looks up no listener for it", async () => {
    const d = await daemon();
    const o = owner({ ok: false, reason: "uid-mismatch" }, () => ({ kind: "observed", listeners: [] }));
    const e = await refusal(d.base, o);
    expect(e.reason).toBe("uid-mismatch");
    expect(e.message).toMatch(/Could not verify that the daemon at .* runs as this user \(uid-mismatch/);
    expect(o.listenerCalls).toBe(0);
    expect(d.requests).toEqual([]);
  });
});

// Real-shaped inspection output. /proc/net/tcp: one LISTEN row (state 0A) on 127.0.0.1:7433 owned by uid 501, one ESTABLISHED row
// (state 01) that must not count, one LISTEN row on another port. Little-endian hex, as an x86/arm64 Linux kernel writes it.
const PROC_TCP = [
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
  "   0: 0100007F:1D09 00000000:0000 0A 00000000:00000000 00:00000000 00000000   501        0 11111 1 0000000000000000 100 0 0 10 0",
  "   1: 0100007F:1D09 0100007F:D05A 01 00000000:00000000 00:00000000 00000000   501        0 22222 1 0000000000000000 20 4 30 10 -1",
  "   2: 00000000:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 33333 1 0000000000000000 100 0 0 10 0",
].join("\n");
const PROC_TCP6 = "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
// `lsof -nP -iTCP:7433 -sTCP:LISTEN -Fpun` on macOS: the daemon on its tailnet address, a wildcard listener of another user.
const LSOF_LISTEN = ["p75987", "u501", "f20", "n100.112.134.84:7433", "p812", "u0", "f9", "n*:7433", "p900", "u501", "f4", "n[::1]:7433", ""].join("\n");

describe("workspaces-0xcq: the listener lookup (diagnostic only)", () => {
  it("reads LISTEN rows, not established ones, from /proc with their uid", () => {
    expect(procListening([PROC_TCP, PROC_TCP6], "LE")).toEqual([
      { address: "127.0.0.1", port: 7433, uid: 501 },
      { address: "0.0.0.0", port: 80, uid: 0 },
    ]);
  });

  it("reads an IPv6 listener and rejects a malformed endpoint", () => {
    const row = "0: 00000000000000000000000001000000:1D09 00000000000000000000000000000000:0000 0A 0 0 0 501 0 11111";
    expect(procListening([`${PROC_TCP6}\n${row}`], "LE")).toEqual([{ address: "::1", port: 7433, uid: 501 }]);
    expect(() => procListening([`${PROC_TCP6}\n${row.replace("01000000:1D09", "invalid:1D09")}`], "LE")).toThrow("Invalid proc socket endpoint");
  });

  it("reads lsof's LISTEN output with pid and uid, including a wildcard and an IPv6 listener", () => {
    expect(lsofListening(LSOF_LISTEN)).toEqual([
      { address: "100.112.134.84", port: 7433, uid: 501, pid: 75987 },
      { address: "*", port: 7433, uid: 0, pid: 812 },
      { address: "::1", port: 7433, uid: 501, pid: 900 },
    ]);
  });

  it("keeps only listeners a connection to the peer could reach: same port, the peer's address or a wildcard", () => {
    const rows = lsofListening(LSOF_LISTEN);
    expect(listenersFor(rows, { address: "100.112.134.84", port: 7433 }).map((r) => r.pid)).toEqual([75987, 812]);
    expect(listenersFor(rows, { address: "100.112.134.84", port: 9999 })).toEqual([]);
  });

  it("the ownership adapter reports what it saw on each platform, and an unreadable inspection as unavailable, never throwing", () => {
    const linux = connectionOwnership({ platform: "linux", uid: () => 501, readTable: (p) => (p.endsWith("6") ? PROC_TCP6 : PROC_TCP), inspectDarwin: () => "" });
    expect(linux.listeners?.({ address: "127.0.0.1", port: 7433 })).toEqual({ kind: "observed", listeners: [{ address: "127.0.0.1", port: 7433, uid: 501 }] });
    const darwin = connectionOwnership({ platform: "darwin", uid: () => 501, readTable: () => "", inspectDarwin: () => "", listDarwinListeners: () => LSOF_LISTEN });
    expect(darwin.listeners?.({ address: "100.112.134.84", port: 7433 })).toEqual({ kind: "observed", listeners: [
      { address: "100.112.134.84", port: 7433, uid: 501, pid: 75987 }, { address: "*", port: 7433, uid: 0, pid: 812 },
    ] });
    const broken = connectionOwnership({ platform: "linux", uid: () => 501, readTable: () => { throw new Error("EACCES"); }, inspectDarwin: () => "" });
    expect(broken.listeners?.({ address: "127.0.0.1", port: 7433 })).toEqual({ kind: "unavailable", reason: "inspection-unavailable" });
  });
});

// Review round 1 (verify-qa F4, F5; exec-cos ruling on F4: the dominant reason names a transient expiry, no-matching-socket on a tie,
// and the listener owner is shown whenever any attempt was no-matching-socket).
/** An ownership port that answers `script[i]` on its i-th inspection and the last entry after that. */
function scripted(script: readonly InspectionResult[], listeners?: Listeners): ConnectionOwnership & { calls: number; listenerCalls: number } {
  const o = {
    calls: 0, listenerCalls: 0,
    ownedByCurrentUser: () => { const r = must(script[Math.min(o.calls, script.length - 1)]); o.calls++; return r.ok; },
    inspect: () => must(script[Math.min(Math.max(0, o.calls - 1), script.length - 1)]),
    ...(listeners ? { listeners: (peer: { address: string; port: number }, t?: number) => { o.listenerCalls++; return listeners(peer, t); } } : {}),
  };
  return o;
}
const NMS: InspectionResult = { ok: false, reason: "no-matching-socket" };
const TIMEOUT: InspectionResult = { ok: false, reason: "inspection-timeout" };
const OWNER: Listeners = () => ({ kind: "observed", listeners: [{ address: "127.0.0.1", port: 7433, uid: 501, pid: 75987 }] });

describe("workspaces-0xcq review: the refusal names the dominant reason, not the last", () => {
  it("F4 (the reviewer's case): four no-matching-socket then a timeout reads 'did not accept this connection', with the owner", async () => {
    const d = await daemon();
    const o = scripted([NMS, NMS, NMS, NMS, TIMEOUT], OWNER);
    // 2000 ms: enough attempts for at least one timeout under any load, and at most ~7 (25+50+100+200+400+800 ms of backoff), so the
    // four no-matching-socket attempts stay dominant (a 4-4 tie also names no-matching-socket).
    const e = await refusal(d.base, o, 2_000);
    expect(e.reasonCounts?.["no-matching-socket"]).toBe(4);
    expect(e.reasonCounts?.["inspection-timeout"] ?? 0).toBeGreaterThan(0);
    expect(e.reasonCounts?.["inspection-timeout"] ?? 0).toBeLessThan(4);
    expect(e.reason).toBe("no-matching-socket");
    expect(e.message).toMatch(/did not accept this connection within/);
    expect(e.message).toContain("uid 501");
    expect(o.listenerCalls).toBe(1);
    expect(d.requests).toEqual([]);
  });

  it("F4 (reverse): mostly timeouts reads 'socket inspection timed out', and still shows the owner because one attempt missed the socket", async () => {
    const d = await daemon();
    const o = scripted([NMS, TIMEOUT], OWNER);
    const e = await refusal(d.base, o, 2_000);  // enough attempts for the timeouts to outnumber the single miss under any load
    expect(e.reasonCounts?.["no-matching-socket"]).toBe(1);
    expect(e.reasonCounts?.["inspection-timeout"] ?? 0).toBeGreaterThan(1);
    expect(e.reason).toBe("inspection-timeout");
    expect(e.message).toMatch(/socket inspection timed out/);
    expect(e.message).toContain("uid 501");
    expect(d.requests).toEqual([]);
  });

  it("F4 (the rule itself): most attempts win; no-matching-socket wins a tie it is part of; otherwise the final reason breaks a tie", () => {
    expect(dominantReason({ "no-matching-socket": 4, "inspection-timeout": 1 }, "inspection-timeout")).toBe("no-matching-socket");
    expect(dominantReason({ "no-matching-socket": 1, "inspection-timeout": 4 }, "no-matching-socket")).toBe("inspection-timeout");
    expect(dominantReason({ "no-matching-socket": 2, "inspection-timeout": 2 }, "inspection-timeout")).toBe("no-matching-socket");
    expect(dominantReason({ "inspection-timeout": 3, "ambiguous-socket": 3 }, "ambiguous-socket")).toBe("ambiguous-socket");
    expect(dominantReason({}, "inspection-timeout")).toBe("inspection-timeout");
  });

  it("F5: ambiguous-socket attempts are counted and named", async () => {
    const d = await daemon();
    const e = await refusal(d.base, owner({ ok: false, reason: "ambiguous-socket" }));
    expect(e.reason).toBe("ambiguous-socket");
    expect(e.reasonCounts).toEqual({ "ambiguous-socket": e.attempts });
    expect(e.message).toContain(`ambiguous-socket ${String(attemptCount(e))}`);
    expect(d.requests).toEqual([]);
  });

  it("a non-transient refusal after transient misses keeps its own reason (a foreign uid is never renamed), and shows the owner", async () => {
    const d = await daemon();
    const o = scripted([NMS, NMS, { ok: false, reason: "uid-mismatch" }], OWNER);
    const e = await refusal(d.base, o);
    expect(e.reason).toBe("uid-mismatch");
    expect(e.reasonCounts).toEqual({ "no-matching-socket": 2, "uid-mismatch": 1 });
    expect(e.message).toMatch(/Could not verify that the daemon at .* runs as this user \(uid-mismatch/);
    expect(o.listenerCalls).toBe(1);
  });
});
