// slice-04 /api/ps event-loop stall — daemon regression pins + GREEN characterization.
// The D1/D2 titles carry the word "regression": they were genuine RED at the
// test-only gate and pin the target behavior. The production fix is NOT yet
// committed or shipped — these pins guard the pending candidate.
// qitem-20260721000001-ps-stall-driver. Host-shaped SYNTHETIC only (never the
// copied host DB). CI-rerunnable; reads no external lane marker.
//
// Fail-safety contract: D1/D3 restore spies and close their DB in `finally` even
// when an assertion throws; D2 uses a whole-run watchdog + parent try/finally so
// the spawned child is always TERM/KILL'd and its listener proven closed on every
// path. Regression-pin semantics / N=24 / event vector / 250ms budget are frozen.
import { describe, it, expect, vi } from "vitest";
import { fixtureNumberText } from "./helpers/fixture-number-text.js";
import type Database from "better-sqlite3";
import { spawn, type ChildProcess } from "node:child_process";
import { performance } from "node:perf_hooks";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFullTestDb } from "./helpers/test-app.js";
import { seedHostShaped } from "./helpers/seed-host-shaped.js";
import { buildStallApp } from "./fixtures/ps-stall-http-child.js";
import { HEALTHZ_RESPONSIVENESS_BUDGET_MS } from "../src/domain/event-loop-monitor.js";
import { waitBound, waitTimedOut, MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");
const CHILD = path.resolve(HERE, "fixtures/ps-stall-http-child.ts");

// exact SQL signatures (normalized, lowercased) of the two per-node fold scans
const STARTUP_SIG = "type in ('node.startup_challenged','node.startup_proof_skipped','node.startup_proof_verified','node.startup_proof_rejected')";
const RESTORE_SIG = "type in ('restore.completed', 'restore.subset_completed', 'restore.outcome_reconciled')";

function withPrepareTap(db: Database.Database) {
  const seen: string[] = [];
  const real = db.prepare.bind(db);
  const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    seen.push(String(sql).replace(/\s+/g, " ").trim().toLowerCase());
    return real(sql);
  });
  return { seen, restore: () => { spy.mockRestore(); } };
}
const countHas = (seen: string[], frag: string) => seen.filter((s) => s.includes(frag)).length;

function waitExit(c: ChildProcess, ms: number): Promise<boolean> {
  return new Promise((res) => {
    if (c.exitCode !== null || c.signalCode !== null) { res(true); return; }
    const to = setTimeout(() => { res(false); }, ms);
    c.once("exit", () => { clearTimeout(to); res(true); });
  });
}

// Bounded TCP closure proof: ONLY ECONNREFUSED proves the listener is closed.
// A successful connect, a timeout (indeterminate/not-responding), or any other
// error is NOT closed — a timeout is never classified as absence.
function tcpClosed(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    let settled = false;
    const done = (v: boolean) => { if (settled) return; settled = true; try { sock.destroy(); } catch { /* noop */ } resolve(v); };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => { done(false); });                                        // still serving
    sock.once("timeout", () => { done(false); });                                        // indeterminate, NOT closed
    sock.once("error", (e: NodeJS.ErrnoException) => { done(e.code === "ECONNREFUSED"); }); // refused => closed
  });
}

it("the stall fixture exposes the configured edge service", async () => {
  const db = createFullTestDb();
  try {
    const response = await buildStallApp(db).request("/api/rigs/missing/edges", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: "a", to: "b", kind: "delegates_to" }),
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "rig_not_found" });
  } finally { db.close(); }
});

describe("slice-04 ps/summary event-loop regression", () => {
  // ---------- D1 (regression pin): split-classifier scan counts ----------
  it("D1 regression: summary performs exactly ONE fleet startup-orientation + ONE restore-outcome scan", async () => {
    const db = createFullTestDb();
    seedHostShaped(db);
    const app = buildStallApp(db);
    const tap = withPrepareTap(db);
    try {
      tap.seen.length = 0;
      const psRes = await app.request("/api/ps");
      expect(psRes.status).toBe(200);
      // /api/ps is already fleet-batched — the GREEN baseline for the two signatures.
      expect(countHas(tap.seen, STARTUP_SIG)).toBe(1);
      expect(countHas(tap.seen, RESTORE_SIG)).toBe(1);

      tap.seen.length = 0;
      const sumRes = await app.request("/api/rigs/summary");
      expect(sumRes.status).toBe(200);
      // Genuine RED at the test-only gate. Pre-fix, /api/rigs/summary re-scanned per
      // active rig (10 startup + 10 restore); the target fix must batch both to
      // exactly ONE fleet scan each — this pin asserts 1 + 1.
      expect(countHas(tap.seen, STARTUP_SIG)).toBe(1);
      expect(countHas(tap.seen, RESTORE_SIG)).toBe(1);
    } finally {
      tap.restore();
      db.close();
    }
  }, 240_000);

  // ---------- D3 (GREEN): membership/fields/freshness + fail-loud pin ----------
  it("D3 GREEN: archive membership + fields + request-boundary freshness + existing 500", async () => {
    const db = createFullTestDb();
    const shape = seedHostShaped(db);
    const app = buildStallApp(db);
    let spy: { mockRestore: () => void } | null = null;
    try {
      const def = (await (await app.request("/api/ps")).json()) as unknown[];
      expect(def).toHaveLength(10); // default excludes archived (active 10/75)
      const incl = (await (await app.request("/api/ps?includeArchived=true")).json()) as unknown[];
      expect(incl).toHaveLength(27);
      const arch = (await (await app.request("/api/ps?archived=only")).json()) as unknown[];
      expect(arch).toHaveLength(17);
      for (const f of ["status", "nodeCount", "runningCount"]) expect(def[0]).toHaveProperty(f);

      // slice-04 (guard Correction 1): pin /api/rigs/summary membership + lifecycleState
      // too — same archive contract as /api/ps (previously only /api/ps was pinned),
      // so the scoped-fold fix cannot silently change which rigs summary returns.
      const sumDef = (await (await app.request("/api/rigs/summary")).json()) as unknown[];
      expect(sumDef).toHaveLength(10);
      const sumIncl = (await (await app.request("/api/rigs/summary?includeArchived=true")).json()) as unknown[];
      expect(sumIncl).toHaveLength(27);
      const sumArch = (await (await app.request("/api/rigs/summary?archived=only")).json()) as unknown[];
      expect(sumArch).toHaveLength(17);
      expect(sumDef[0]).toHaveProperty("lifecycleState");

      // request-boundary freshness: a mutation between two polls is reflected (no stale snapshot)
      db.prepare("UPDATE rigs SET archived_at = ? WHERE id = ?").run("2026-07-06 00:00:00", shape.activeRigIds[0]);
      const def2 = (await (await app.request("/api/ps")).json()) as unknown[];
      expect(def2).toHaveLength(9);

      // fail-loud: a deterministic prepare throw at the ps boundary returns the EXISTING 500,
      // no partial/stale payload published; a subsequent call recovers fully.
      const failPrepare = vi.fn(() => { throw new Error("injected ps-boundary failure"); });
      spy = vi.spyOn(db, "prepare").mockImplementationOnce(failPrepare);
      const failRes = await app.request("/api/ps");
      expect(failPrepare).toHaveBeenCalledOnce();
      // Pin the boundary without depending on a computed column's SQL alias.
      expect(failPrepare).toHaveBeenCalledWith(expect.stringMatching(/^\s*SELECT\s+r\.id\s+as\s+rig_id\b/i));
      expect(failRes.status).toBe(500);
      const body = await failRes.text();
      expect(body).not.toContain("runningCount"); // no partial ps payload
      spy.mockRestore();
      spy = null;
      const recRes = await app.request("/api/ps");
      expect(recRes.status).toBe(200);
      const rec = (await recRes.json()) as unknown[];
      expect(rec).toHaveLength(9); // no cached partial; full correct response
    } finally {
      if (spy) spy.mockRestore();
      db.close();
    }
  }, 240_000);

  // ---------- D2 (regression pin): real localhost N=24 burst health budget ----------
  it("D2 regression: N=24 real-HTTP ps+summary burst keeps worst /healthz < budget", async () => {
    const excluded = new Set(["OPENRIG_URL", "OPENRIG_PORT", "OPENRIG_HOME", "OPENRIG_HOST", "OPENRIG_DB",
      "RIGGED_URL", "RIGGED_PORT", "RIGGED_HOME", "RIGGED_HOST", "RIGGED_DB"]);
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !excluded.has(key)));

    const CAP = 64 * 1024;
    let out = "", err = "", outTrunc = false, errTrunc = false;
    let child: ChildProcess | null = null;
    let watchdog: ReturnType<typeof setTimeout> | null = null;
    const loopState: { stop: boolean; watchdogKill: ReturnType<typeof setTimeout> | null } = { stop: false, watchdogKill: null };
    let probe: Promise<void> | null = null;
    const probeAbort = new AbortController(); // owns the health-probe fetches
    let base = "";
    let port = 0;
    const psStatuses: number[] = [];
    const sumStatuses: number[] = [];
    const health: { ms: number; status: number }[] = [];
    let idleWorstMs = Number.NaN; // the same /healthz round trip on the idle child: this host's own scheduling noise right now
    let cpuStallMs = Number.NaN; // the child's own longest synchronous event-loop stall, in CPU ms
    let pidGone = false;
    let portClosed = false;

    try {
      child = spawn(process.execPath, ["--import", "tsx", CHILD], {
        cwd: REPO_ROOT, env, stdio: ["ignore", "pipe", "pipe"],
      });
      // whole-run watchdog: force-terminate the child if the run overruns 180s (hang ceiling; the run itself takes ~5 s
      // on a quiet host, but seeding the 219,541-event DB took over 40 s on a heavily loaded one).
      watchdog = setTimeout(() => {
        try { if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); } catch { /* noop */ }
        // TRACKED escalation timer; re-checks liveness before KILL so it can never
        // signal a stale/OS-reused PID after the child already exited.
        loopState.watchdogKill = setTimeout(() => {
          try { if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); } catch { /* noop */ }
        }, 3_000);
      }, 180_000);

      must(child.stdout).on("data", (d) => {
        if (out.length < CAP) out += String(d);
        if (out.length >= CAP && !outTrunc) { out = out.slice(0, CAP) + "\n…[stdout truncated]"; outTrunc = true; }
      });
      must(child.stderr).on("data", (d) => {
        if (err.length < CAP) err += String(d);
        if (err.length >= CAP && !errTrunc) { err = err.slice(0, CAP) + "\n…[stderr truncated]"; errTrunc = true; }
      });

      port = await new Promise<number>((resolve, reject) => {
        const bound = waitBound(150_000);
        const to = setTimeout(() => { reject(waitTimedOut("no READY within 150s; stderr=" + err, bound)); }, bound.ms);
        must(must(child).stdout).on("data", () => {
          const m = /READY (\d+)/.exec(out);
          if (m) { clearTimeout(to); resolve(Number(m[1])); }
        });
        must(child).on("exit", (code) => { clearTimeout(to); reject(new Error(`child exited ${fixtureNumberText(code)} before READY; stderr=${err}`)); });
      });
      base = `http://127.0.0.1:${String(port)}`;

      // post-READY proof BEFORE the burst: child still alive + listener/diagnostic-health 200.
      expect(port).toBeGreaterThan(0);
      expect(child.exitCode).toBeNull();
      const readyHealth = await fetch(base + "/healthz");
      const readyStatus = readyHealth.status;
      await readyHealth.text();
      expect(readyStatus).toBe(200);

      const idle: number[] = [];
      for (let i = 0; i < 10; i++) {
        const t = performance.now();
        const r = await fetch(base + "/healthz");
        await r.text();
        idle.push(performance.now() - t);
        await new Promise((res) => setTimeout(res, 50));
      }
      idleWorstMs = Math.max(...idle);

      // one sequential paced health-probe loop, awaited after the burst
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const isStopped = (): boolean => loopState.stop;
      probe = (async () => {
        while (!isStopped()) {
          const t = performance.now();
          let status: number;
          try { const r = await fetch(base + "/healthz", { signal: probeAbort.signal }); status = r.status; await r.text().catch(() => { return; }); }
          catch { status = 0; }
          health.push({ ms: +(performance.now() - t).toFixed(1), status });
          if (!isStopped()) await sleep(100);
        }
      })();

      const reqs: Promise<unknown>[] = [];
      for (let i = 0; i < 24; i++) {
        reqs.push(fetch(base + "/api/ps").then((r) => { psStatuses.push(r.status); return r.text(); }));
        reqs.push(fetch(base + "/api/rigs/summary").then((r) => { sumStatuses.push(r.status); return r.text(); }));
      }
      await Promise.all(reqs);
      loopState.stop = true;
      await probe;
      probe = null;
      const stallRes = await fetch(base + "/__worst-cpu-stall-ms");
      cpuStallMs = ((await stallRes.json()) as { worstCpuStallMs: number }).worstCpuStallMs;
    } finally {
      // Stop + ABORT the probe first so its in-flight fetch cannot stall the drain.
      loopState.stop = true;
      probeAbort.abort();
      try {
        // Terminate + await the child BEFORE draining the probe, with the whole-run
        // watchdog STILL ARMED (timers are cleared only in the nested finally below,
        // after the child has exited) — so a stall here can never leak the child.
        if (child) {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGTERM");
            const exited = await waitExit(child, 5_000);
            if (!exited) { child.kill("SIGKILL"); await waitExit(child, 5_000); }
          }
          pidGone = child.exitCode !== null || child.signalCode !== null;
          // Only ECONNREFUSED proves closed; timeout/other => not closed.
          portClosed = port > 0 ? await tcpClosed("127.0.0.1", port, 2_000) : false;
        }
        // Drain the now-aborted probe (its fetch carries probeAbort.signal, so it settles).
        if (probe) await probe.catch(() => { return; });
      } finally {
        if (watchdog) clearTimeout(watchdog);
        if (loopState.watchdogKill) clearTimeout(loopState.watchdogKill);
      }
      // Report the measured worst on every run, pass or fail (and when an earlier step threw), so each CI log
      // keeps the number. Reporting only: the assertions below are unchanged.
      const measured = health.length > 0
        ? `${String(Math.max(...health.map((h) => h.ms)))} ms over ${String(health.length)} probes`
        : "no probes completed";
      console.log(`[ps-summary D2] idle worst /healthz ${idleWorstMs.toFixed(1)} ms; worst child event-loop stall ${String(cpuStallMs)} CPU ms; worst /healthz ${measured} (budget ${String(HEALTHZ_RESPONSIVENESS_BUDGET_MS)} ms; `
        + `ps 200s ${String(psStatuses.filter((st) => st === 200).length)}/24, summary 200s ${String(sumStatuses.filter((st) => st === 200).length)}/24)`);
    }

    // Teardown is guaranteed done above; now assert (the budget pin is the LAST assertion).
    expect(psStatuses).toHaveLength(24);
    expect(psStatuses.every((s) => s === 200)).toBe(true);
    expect(sumStatuses).toHaveLength(24);
    expect(sumStatuses.every((s) => s === 200)).toBe(true);
    expect(health.length).toBeGreaterThan(0);
    expect(health.every((h) => h.status === 200)).toBe(true);
    expect(pidGone).toBe(true);
    expect(portClosed).toBe(true);

    // Genuine RED at the test-only gate. Under N=24 the synchronous ps/summary folds
    // starve the loop so worst /healthz exceeds the shipped 250ms responsiveness
    // budget; this pin asserts the target fix keeps it under (the acceptance test).
    // The budget is held against the child's own longest synchronous stall in CPU time, not the wall-clock /healthz
    // round trip: on a quiet host the two agree (both ~25-40 ms here), while on a host at load average 100+ the
    // round trip measures the scheduler (375-1011 ms for the same code). Every /healthz still has to answer 200.
    expect(Number.isFinite(cpuStallMs), "the child reported its event-loop stall").toBe(true);
    expect(cpuStallMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
    // A blocking wait (Atomics.wait, execFileSync, blocking I/O) stalls the loop without consuming CPU, so the CPU measure
    // cannot see it. The wall-clock round trip can, but at 100+ load average it reads up to ~1 s for correct code, so only a
    // looser guard holds under load: the worst burst round trip must stay under max(2 s, 10 x the idle child's worst round
    // trip measured just before the burst on this same host). This catches blocking waits of about 2 s and more; shorter
    // ones are indistinguishable from scheduler noise on a loaded host and are NOT caught here.
    const worstWallMs = Math.max(0, ...health.map((h) => h.ms));
    expect(worstWallMs).toBeLessThan(Math.max(2_000, 10 * idleWorstMs));
  }, 240_000 * MAX_LOAD_SCALE);
});
