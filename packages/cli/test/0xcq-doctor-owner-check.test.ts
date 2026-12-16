// workspaces-0xcq: `rig doctor` must fail its daemon row whenever the owner check that `rig send` runs would refuse the daemon.
// On stu a seat's credentialed `rig send` failed ERR_CREDENTIAL_OWNER_UNVERIFIED (no-matching-socket) while `rig doctor` could not
// report it: doctor's host rows carry no credential, and the verified transport only inspects the socket of a credentialed request
// (verified-credential-fetch.ts credentialFetch). Every listener here binds loopback (test-listen-loopback-census); the probe rows
// therefore turn loopback trust off, so the ownership port is really consulted, as it is for stu's tailnet daemon.
import http from "node:http";
import { Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Command } from "commander";
import { verifyDaemonOwner } from "@openrig/daemon/credential-transport";
import { doctorCommand, doctorOwnerVerdict, fetchProtectedDoctorHostRows, productionDoctorDeps, runDoctorChecks, type DoctorDeps, type DoctorHostRowsTransport } from "../src/commands/doctor.js";
import type { ConnectionOwnership } from "../src/connection-ownership.js";
import type { LocalHostFacts } from "../src/host-readiness.js";
import { PeerUidUnverifiedError } from "../src/peer-uid-unverified.js";
import { allowFetchTarget, resetFetchAllowlist } from "./fetch-guard.js";
import { stubConfigStore } from "./helpers/stub-config-store.js";

/** The port a listening server bound, without a cast. */
function portOf(server: http.Server): number {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the server is not listening on a TCP port");
  return address.port;
}

const servers: http.Server[] = [];
const closeAll = async (): Promise<void> => { await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => { r(undefined); })))); };
afterEach(async () => { resetFetchAllowlist(); await closeAll(); });

/** A stand-in daemon on loopback that answers the doctor's host request with one passing row, and records each request. */
async function startDaemon(): Promise<{ base: string; requests: string[] }> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method ?? ""} ${req.url ?? ""}`);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ rows: [{ name: "seat_shell", status: "pass", message: "login shell starts" }] }));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => { r(); }));
  const base = `http://127.0.0.1:${String(portOf(server))}`;
  allowFetchTarget(base);  // the suite's fetch guard (P37) refuses unregistered origins
  return { base, requests };
}

/** The owner check's verdict for every connection: a fixed result, so a row does not depend on this host's socket table. */
function ownership(result: { ok: true } | { ok: false; reason: "uid-mismatch" | "no-matching-socket" }): ConnectionOwnership & { calls: number } {
  const o = { calls: 0, ownedByCurrentUser: () => { o.calls++; return result.ok; }, inspect: () => result };
  return o;
}

function deps(fetchHostRows: DoctorDeps["fetchHostRows"]): DoctorDeps {
  const facts: LocalHostFacts = {
    platform: "linux", uid: 1000, readFile: () => null, readdir: () => null, readlink: () => null, stat: () => null,
    gitTemplateHasExclude: () => true, registeredHosts: () => null,
  };
  return {
    readSeatProcesses: () => [], exists: () => true, baseDir: "/install/cli/dist", readFile: () => null,
    exec: (cmd: string) => (cmd === "hc --version" ? "hc 0.1.16\n" : ""), checkPort: () => Promise.resolve(true),
    configStore: stubConfigStore({
      daemon: { port: 7433, host: "127.0.0.1" }, db: { path: "/tmp/openrig/openrig.sqlite" },
      transcripts: { enabled: true, path: "/tmp/openrig/transcripts", lines: 1000, pollIntervalSeconds: 2 },
    }),
    platform: "darwin", mkdirp: () => { /* noop */ }, checkWritable: () => { /* noop */ },
    readHcHello: () => Promise.resolve({ kind: "no_core", detail: "fixture: no core" }),
    localHostFacts: facts, fetchHostRows,
  };
}

async function runDoctor(d: DoctorDeps): Promise<{ name: string; status: string; message: string }[]> {
  const logs: string[] = []; const orig = console.log; const exit = process.exitCode;
  console.log = (...a: unknown[]) => { logs.push(a.join(" ")); };
  try { const p = new Command(); p.exitOverride(); p.addCommand(doctorCommand(d)); await p.parseAsync(["node", "rig", "doctor", "--json", "--no-seat-shell"]); }
  finally { console.log = orig; process.exitCode = exit; }
  const parsed: unknown = JSON.parse(logs.join("\n"));
  const checks = typeof parsed === "object" && parsed !== null && "checks" in parsed ? parsed.checks : undefined;
  if (!Array.isArray(checks)) throw new Error("doctor --json printed no checks array");
  return checks.map((c: unknown) => {
    const row = typeof c === "object" && c !== null ? c : {};
    const field = (k: string): string => { const v: unknown = k in row ? Reflect.get(row, k) : undefined; return typeof v === "string" ? v : ""; };
    return { name: field("name"), status: field("status"), message: field("message") };
  });
}

/** The probe rig send's check makes, with loopback trust off so a loopback stand-in is judged like stu's tailnet daemon. */
const strictProbe = (base: string, owner?: ConnectionOwnership): Promise<void> => verifyDaemonOwner(base, owner, undefined, false);

describe("workspaces-0xcq: rig doctor runs the owner check rig send runs", () => {
  it("CONTROL: an owner check that passes shows the daemon's own rows", async () => {
    const daemon = await startDaemon(); const owner = ownership({ ok: true });
    const checks = await runDoctor(deps((input) => fetchProtectedDoctorHostRows(daemon.base, input, owner, strictProbe)));
    expect(checks.find((c) => c.name === "seat_shell")?.status).toBe("pass");
    expect(checks.find((c) => c.name === "host_daemon_checks")).toBeUndefined();
  });

  it("an owner check that refuses the daemon fails the daemon row with ERR_CREDENTIAL_OWNER_UNVERIFIED and its reason", async () => {
    const daemon = await startDaemon(); const owner = ownership({ ok: false, reason: "uid-mismatch" });
    const checks = await runDoctor(deps((input) => fetchProtectedDoctorHostRows(daemon.base, input, owner, strictProbe)));
    const row = checks.find((c) => c.name === "host_daemon_checks");
    expect(row?.status, JSON.stringify(checks)).toBe("fail");
    expect(row?.message).toContain("ERR_CREDENTIAL_OWNER_UNVERIFIED");
    expect(row?.message).toContain("uid-mismatch");
    // Nothing from an unverified daemon is shown as this host's state, and nothing was asked of it.
    expect(checks.find((c) => c.name === "seat_shell")).toBeUndefined();
    expect(daemon.requests).toEqual([]);
  });

  it("a daemon that cannot be reached still reads as skipped, not as a failure of its owner and not as a crash", async () => {
    const daemon = await startDaemon(); const closedBase = daemon.base;
    await closeAll();
    const checks = await runDoctor(deps((input) => fetchProtectedDoctorHostRows(closedBase, input, ownership({ ok: true }), strictProbe)));
    expect(checks.find((c) => c.name === "host_daemon_checks")?.status).toBe("skipped");
  });
});

describe("workspaces-0xcq: verifyDaemonOwner, the credential-free owner check", () => {
  it("retries a transient no-matching-socket within its budget and reports it as rig send would, with the tries; sends nothing", async () => {
    const daemon = await startDaemon(); const owner = ownership({ ok: false, reason: "no-matching-socket" });
    const refusal = await verifyDaemonOwner(daemon.base, owner, 400, false).then(() => null, (e: unknown) => e);
    if (!(refusal instanceof PeerUidUnverifiedError)) throw new Error(`expected an owner refusal, got ${String(refusal)}`);
    expect(refusal.code).toBe("ERR_CREDENTIAL_OWNER_UNVERIFIED");
    expect(refusal.reason).toBe("no-matching-socket");
    expect(refusal.attempts).toBeGreaterThan(1);
    expect(owner.calls).toBe(refusal.attempts);
    expect(daemon.requests).toEqual([]);
  });

  it("resolves for a daemon its ownership port accepts, and trusts loopback by default as DaemonClient.homeFetch does", async () => {
    const daemon = await startDaemon();
    await expect(verifyDaemonOwner(daemon.base, ownership({ ok: true }), undefined, false)).resolves.toBeUndefined();
    const refusing = ownership({ ok: false, reason: "uid-mismatch" });
    await expect(verifyDaemonOwner(daemon.base, refusing)).resolves.toBeUndefined();
    expect(refusing.calls).toBe(0);
  });
});

// Review round 1 (verify-qa F1-F3, and the default-probe survivor).
const NO_RECORDED_DAEMON = { tailnetAddress: null, recordedHost: null, port: null };

describe("workspaces-0xcq review: doctor checks exactly where rig send checks", () => {
  it("F1: a daemon on another host is never owner-checked, as rig send never checks it (the seat credential never goes there)", async () => {
    let probes = 0;
    const verdict = await doctorOwnerVerdict("http://daemon.other-host.example:7433", { addresses: NO_RECORDED_DAEMON, probe: () => { probes++; return Promise.resolve(); } });
    expect(verdict).toBeNull();
    expect(probes).toBe(0);
  });

  it("F1 control: this home's daemon (loopback) is owner-checked, and a refusal is returned as the verdict", async () => {
    let probes = 0;
    const refusal = new PeerUidUnverifiedError("http://127.0.0.1:7433", false, "uid-mismatch");
    const verdict = await doctorOwnerVerdict("http://127.0.0.1:7433", { addresses: NO_RECORDED_DAEMON, probe: () => { probes++; return Promise.reject(refusal); } });
    expect(probes).toBe(1);
    expect(verdict).toBe(refusal);
  });

  it("wiring: doctor's default probe is the real one (it opens a connection to the daemon and sends nothing on it)", async () => {
    let connections = 0;
    const server = http.createServer((_req, res) => { res.end("{}"); });
    const firstConnection: Promise<void> = new Promise((resolve) => {
      server.once("connection", () => { resolve(); });
    });
    server.on("connection", () => { connections++; });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => { r(); }));
    const base = `http://127.0.0.1:${String(portOf(server))}`;
    const requests: string[] = []; server.on("request", (req) => { requests.push(String(req.url)); });
    expect(await doctorOwnerVerdict(base, { addresses: NO_RECORDED_DAEMON })).toBeNull();
    // workspaces-jwan5: on Darwin kqueue, the client's `connect` (and synchronous loopback resolve) can fire in an
    // earlier poll turn than the same-process server's `accept` (`connection` event); wait boundedly for accept.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        firstConnection,
        new Promise<void>((resolve) => { timer = setTimeout(() => { resolve(); }, 500); }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    expect(connections).toBe(1);
    expect(requests).toEqual([]);
  });

  it("F2: the probe's connect is bounded: a connection that never completes is given up within the bound", async () => {
    const started = Date.now();
    const outcome = await verifyDaemonOwner("http://192.0.2.1:7433", ownership({ ok: true }), undefined, true, { connectTimeoutMs: 200, open: () => new Socket() })
      .then(() => null, (e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(2_000);
    if (!(outcome instanceof TypeError)) throw new Error(`expected a connect failure, got ${String(outcome)}`);
    const cause: unknown = outcome.cause;
    expect(typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined).toBe("UND_ERR_CONNECT_TIMEOUT");
  });

  it("F3: with a refused daemon, the port row and spec-vs-live conformance do not read as healthy (control: they pass without it)", async () => {
    const spec = "name: r\npods:\n  - id: dev\n    members:\n      - id: impl\n        runtime: claude-code\n";
    const refusal = new PeerUidUnverifiedError("http://127.0.0.1:7433", false, "no-matching-socket", undefined, { attempts: 15, elapsedMs: 10_000, budgetMs: 10_000 });
    const rowsWith = async (verdict: PeerUidUnverifiedError | null) => {
      const d: DoctorDeps = {
        ...deps(() => Promise.resolve({ status: 200, rows: [] })),
        checkPort: () => Promise.resolve(false),
        recordedDaemonUrl: () => "http://127.0.0.1:7433",  // the home names its daemon, so the port row asks it
        fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ status: "ok" }) }),
        specPath: "/s/rig.yaml", readFile: (f: string) => (f === "/s/rig.yaml" ? spec : null),
        fetchLiveLogicalIds: () => Promise.resolve(["dev.impl"]),
        daemonOwner: () => Promise.resolve(verdict),
      };
      const { asyncChecks } = runDoctorChecks(d, []);
      const rows = await Promise.all(asyncChecks);
      return { port: rows.find((r) => r.name === "port"), conformance: rows.find((r) => r.name === "spec_live_conformance") };
    };
    const ok = await rowsWith(null);
    expect(ok.port?.status, JSON.stringify(ok.port)).toBe("pass");
    expect(ok.conformance?.status, JSON.stringify(ok.conformance)).toBe("pass");
    const refused = await rowsWith(refusal);
    expect(refused.port?.status).toBe("fail");
    expect(refused.port?.message).toContain("ERR_CREDENTIAL_OWNER_UNVERIFIED");
    expect(refused.conformance?.status).toBe("fail");
    expect(refused.conformance?.message).toContain("ERR_CREDENTIAL_OWNER_UNVERIFIED");
  });
});

// Review round 2 (verify-qa R1): the production composition. The real doctor deps (productionDoctorDeps) with only the parts a test
// cannot reach without a live daemon replaced: the home base, its addresses, the owner probe and the host-rows transport. Rows that
// have nothing to do with ownership are stubbed so the run stays on this test's fixtures. The owner verdict, its memo, `daemonOwner`
// and the host rows' probe are production code here.
describe("workspaces-0xcq review R1: rig doctor's own wiring runs the owner check for every daemon row", () => {
  const spec = "name: r\npods:\n  - id: dev\n    members:\n      - id: impl\n        runtime: claude-code\n";
  const run = async (probe: () => Promise<void>) => {
    let probes = 0; let hostRequests = 0;
    const hostRows: DoctorHostRowsTransport = async (_base, _input, ownerProbe) => {
      await ownerProbe();
      hostRequests++;
      return { status: 200, rows: [{ name: "seat_shell", status: "pass", message: "login shell starts" }] };
    };
    const production = productionDoctorDeps({ spec: "/s/rig.yaml" }, () => Promise.resolve(["dev.impl"]), hostRows, {
      homeDaemonBase: () => "http://127.0.0.1:7433",
      homeAddresses: NO_RECORDED_DAEMON,
      ownerProbe: () => { probes++; return probe(); },
    });
    const d: DoctorDeps = {
      ...production,
      // not ownership: kept off this host
      exec: (cmd: string) => (cmd === "hc --version" ? "hc 0.1.16\n" : ""), readSeatProcesses: () => [], exists: () => true, baseDir: "/install/cli/dist",
      readFile: (f: string) => (f === "/s/rig.yaml" ? spec : null), checkPort: () => Promise.resolve(false),
      recordedDaemonUrl: () => "http://127.0.0.1:7433",
      fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ status: "ok" }) }),
      readHcHello: () => Promise.resolve({ kind: "no_core", detail: "fixture: no core" }),
      localHostFacts: deps(() => Promise.resolve(null)).localHostFacts, mkdirp: () => { /* noop */ }, checkWritable: () => { /* noop */ },
    };
    const checks = await runDoctor(d);
    return { checks, probes, hostRequests, row: (n: string) => checks.find((c) => c.name === n) };
  };

  it("CONTROL: an owner check that passes leaves the daemon's rows healthy, and the check runs once for the whole run", async () => {
    const r = await run(() => Promise.resolve());
    expect(r.row("port")?.status, JSON.stringify(r.row("port"))).toBe("pass");
    expect(r.row("spec_live_conformance")?.status, JSON.stringify(r.row("spec_live_conformance"))).toBe("pass");
    expect(r.row("seat_shell")?.status).toBe("pass");
    expect(r.probes).toBe(1);
  });

  it("a refused daemon fails the host rows, the port row and spec-vs-live, with the check run once and the host request never made", async () => {
    const refusal = new PeerUidUnverifiedError("http://127.0.0.1:7433", false, "uid-mismatch");
    const r = await run(() => Promise.reject(refusal));
    expect(r.row("host_daemon_checks")?.status, JSON.stringify(r.checks)).toBe("fail");
    expect(r.row("host_daemon_checks")?.message).toContain("ERR_CREDENTIAL_OWNER_UNVERIFIED");
    expect(r.row("port")?.status).toBe("fail");
    expect(r.row("spec_live_conformance")?.status).toBe("fail");
    expect(r.row("seat_shell")).toBeUndefined();
    expect(r.hostRequests).toBe(0);
    expect(r.probes).toBe(1);
  });
});

// Review round 3 nit (verify-qa, exec-cos): the forwarding lambda in doctorCommand is the production path, so it is driven for real here:
// the production deps with only host-facing deps laid over them (no live process scan; the suite forbids one), OPENRIG_URL naming a
// loopback stand-in daemon. A loopback daemon is trusted, so the probe passes, but it still opens
// its own connection and sends nothing on it. /healthz answers 503, so the port row never reads the verdict, and with no --spec there is
// no conformance row: the host rows are then the only path that runs the probe. Real forwarding gives exactly one such empty connection,
// before the host request; forwarding a no-op probe gives none.
describe("workspaces-0xcq: the real rig doctor forwards the owner probe to its host rows", () => {
  it("opens the probe's own connection (no request on it) before the host-rows request", async () => {
    const requestsOn: Map<object, number> = new Map(); const order: string[] = [];
    const server = http.createServer((req, res) => {
      requestsOn.set(req.socket, (requestsOn.get(req.socket) ?? 0) + 1);
      order.push(`${req.method ?? ""} ${req.url ?? ""}`);
      if (req.url === "/healthz") { res.statusCode = 503; res.end("{}"); return; }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ rows: [{ name: "seat_shell", status: "pass", message: "login shell starts" }] }));
    });
    const connections: object[] = [];
    server.on("connection", (socket) => { connections.push(socket); order.push(`connect ${String(connections.length)}`); });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => { r(); }));
    const base = `http://127.0.0.1:${String(portOf(server))}`;
    allowFetchTarget(base);
    const saved = process.env["OPENRIG_URL"];
    process.env["OPENRIG_URL"] = base;
    const logs: string[] = []; const orig = console.log; const exit = process.exitCode;
    console.log = (...a: unknown[]) => { logs.push(a.join(" ")); };
    try {
      // Only host-facing deps are laid over the production ones: no live process scan, no provider binaries, no hc core.
      const host = deps(() => Promise.resolve(null));
      const program = new Command(); program.exitOverride();
      program.addCommand(doctorCommand(undefined, {
        readSeatProcesses: () => [], exec: host.exec, readHcHello: host.readHcHello, localHostFacts: host.localHostFacts,
        exists: () => true, baseDir: "/install/cli/dist", mkdirp: () => { /* noop */ }, checkWritable: () => { /* noop */ },
      }));
      await program.parseAsync(["node", "rig", "doctor", "--json", "--no-seat-shell"]);
    } finally {
      console.log = orig; process.exitCode = exit;
      if (saved === undefined) Reflect.deleteProperty(process.env, "OPENRIG_URL"); else process.env["OPENRIG_URL"] = saved;
    }
    const empty = connections.filter((c) => (requestsOn.get(c) ?? 0) === 0);
    expect(empty, order.join(" | ")).toHaveLength(1);
    const [emptyConnection] = empty;
    if (emptyConnection === undefined) throw new Error(`expected one empty probe connection: ${order.join(" | ")}`);
    const probeAt = order.indexOf(`connect ${String(connections.indexOf(emptyConnection) + 1)}`);
    const hostAt = order.indexOf("POST /api/doctor/host");
    expect(hostAt, order.join(" | ")).toBeGreaterThan(probeAt);
  }, 60_000);
});
