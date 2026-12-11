// workspaces-0xcq: `rig doctor` must fail its daemon row whenever the owner check that `rig send` runs would refuse the daemon.
// On stu a seat's credentialed `rig send` failed ERR_CREDENTIAL_OWNER_UNVERIFIED (no-matching-socket) while `rig doctor` could not
// report it: doctor's host rows carry no credential, and the verified transport only inspects the socket of a credentialed request
// (verified-credential-fetch.ts credentialFetch). Every listener here binds loopback (test-listen-loopback-census); the probe rows
// therefore turn loopback trust off, so the ownership port is really consulted, as it is for stu's tailnet daemon.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Command } from "commander";
import { verifyDaemonOwner } from "@openrig/daemon/credential-transport";
import { doctorCommand, fetchProtectedDoctorHostRows, type DoctorDeps } from "../src/commands/doctor.js";
import type { ConnectionOwnership } from "../src/connection-ownership.js";
import type { LocalHostFacts } from "../src/host-readiness.js";
import { PeerUidUnverifiedError } from "../src/peer-uid-unverified.js";
import { allowFetchTarget, resetFetchAllowlist } from "./fetch-guard.js";
import { stubConfigStore } from "./helpers/stub-config-store.js";

const servers: http.Server[] = [];
const closeAll = async (): Promise<void> => { await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(undefined))))); };
afterEach(async () => { resetFetchAllowlist(); await closeAll(); });

/** A stand-in daemon on loopback that answers the doctor's host request with one passing row, and records each request. */
async function startDaemon(): Promise<{ base: string; requests: string[] }> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ rows: [{ name: "seat_shell", status: "pass", message: "login shell starts" }] }));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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
    platform: "darwin", mkdirp: () => {}, checkWritable: () => {},
    readHcHello: () => Promise.resolve({ kind: "no_core", detail: "fixture: no core" }),
    localHostFacts: facts, fetchHostRows,
  };
}

async function runDoctor(d: DoctorDeps): Promise<Array<{ name: string; status: string; message: string }>> {
  const logs: string[] = []; const orig = console.log; const exit = process.exitCode;
  console.log = (...a: unknown[]) => { logs.push(a.join(" ")); };
  try { const p = new Command(); p.exitOverride(); p.addCommand(doctorCommand(d)); await p.parseAsync(["node", "rig", "doctor", "--json", "--no-seat-shell"]); }
  finally { console.log = orig; process.exitCode = exit; }
  return (JSON.parse(logs.join("\n")) as { checks: Array<{ name: string; status: string; message: string }> }).checks;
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
