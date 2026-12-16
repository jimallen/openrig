// workspaces-o9o.81: a port a test hands to something that binds it later is claimed, so two test processes are never handed the same one.
// Measured on release 4's suites: two copies of delivery-review.real (two heavy-run slots) took one port (/api/health answered from the
// other run's daemon), and a scenario daemon died on EADDRINUSE on a port its helper had probed and released. The rows below run a second
// test process for real (a child node process using the same helper); the OS's offer is steered through the helper's probe seam, since the
// OS cannot be made to repeat a port on demand. The census row keeps every new probe-then-release site on the helper.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { mkTemp } from "./helpers/temp-roots.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";

// Only this file and its child processes share these claims: another suite's sweeper must not remove a staged dead claim.
const previousTmp = process.env["TMPDIR"];
const privateTmp = mkTemp(join(tmpdir(), "j793-claims-"));
process.env["TMPDIR"] = privateTmp;
const { claimPort, claimTestPort, probeFreePort, releasePort, TEST_PORT_CLAIMS_DIR } = await import("./helpers/test-ports.js");
if (TEST_PORT_CLAIMS_DIR !== join(privateTmp, "openrig-test-ports")) throw new Error("port claims were loaded before the private test directory");
afterAll(() => { if (previousTmp === undefined) delete process.env["TMPDIR"]; else process.env["TMPDIR"] = previousTmp; });

// Above Linux PID_MAX_LIMIT and Darwin PID_MAX, yet within Node's signed pid range. Check ESRCH rather than assume the host agrees.
const NEVER_ALLOCATED_PID = 2147483647;
function neverLivePid(): string {
  try { process.kill(NEVER_ALLOCATED_PID, 0); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return String(NEVER_ALLOCATED_PID);
    throw err;
  }
  throw new Error(`expected pid ${String(NEVER_ALLOCATED_PID)} to be unavailable`);
}

const HELPER = resolve(import.meta.dirname, "helpers/test-ports.ts");
const DAEMON_PKG = resolve(import.meta.dirname, "..");
const REPO = resolve(DAEMON_PKG, "../..");

// workspaces-cpx: the shared claims folder holds the claims of every test process a kill or a crash stopped before its exit hook ran
// (measured on Sparky 2026-11-19: 6,298 claim files, 6,249 of them a dead pid's, all in 32769..46883, where listen(0) offers its ports).
// claimTestPort reclaims such a claim; the staging below once accepted only a port with NO claim file, so a run of offers landing on dead
// claims exhausted it ("no unclaimed free port to stage a claim on"). It now stages on a port this process claimed through claimTestPort.

/** A free port with a claim file of `content` staged on it: a port this process claimed (claimTestPort, which reclaims a dead claimant's
 *  file, so leaked claims cannot exhaust it), its own claim file then rewritten to the staged state. */
async function stagedClaim(content: string, probe: () => Promise<number> = probeFreePort): Promise<{ p: number; file: string }> {
  const p = await claimTestPort({ probe });
  const file = join(TEST_PORT_CLAIMS_DIR, String(p));
  writeFileSync(file, content);
  return { p, file };
}

/** A port with no claim file, claimed now by this process through claimPort (the "absent" state): a port claimed as above and released,
 *  so absent again, then claimed from absent; retried if another process took it in between. */
async function claimFromAbsent(probe: () => Promise<number> = probeFreePort): Promise<number> {
  for (let i = 0; i < 50; i += 1) {
    const p = await claimTestPort({ probe });
    releasePort(p);
    if (!existsSync(join(TEST_PORT_CLAIMS_DIR, String(p))) && claimPort(p)) return p;
  }
  throw new Error("no absent claim to take");
}

/** Rewrites this process's own claim on `port` to a pid that is gone; throws for a claim it does not hold. */
function makeOwnClaimStale(port: number): void {
  const file = join(TEST_PORT_CLAIMS_DIR, String(port));
  const owner = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  if (owner !== String(process.pid)) throw new Error(`port ${String(port)} is not this process's claim (owner ${owner || "none"})`);
  const gone = neverLivePid();
  writeFileSync(file, gone);
}

/** Another test process: imports the same helper and runs `body` (an async function body with `h` bound to the helper module). */
function otherProcess(body: string, opts: { keepAlive?: boolean } = {}): Promise<{ out: string; pid: number; code: number | null; exited: Promise<number | null>; stop(): void }> {
  const code = `const h = await import(${JSON.stringify(pathToFileURL(HELPER).href)});\n(async () => { ${body} })().then(` +
    `(v) => { process.stdout.write(JSON.stringify(v ?? null) + "\\n"); ${opts.keepAlive ? "setTimeout(() => process.exit(0), 60000);" : "process.exit(0);"} }, ` +
    `(e) => { process.stdout.write(JSON.stringify({ error: String(e && e.message || e) }) + "\\n"); process.exit(0); });`;
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { cwd: DAEMON_PKG, stdio: ["ignore", "pipe", "pipe"] });
    const stop = () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); };
    const exited: Promise<number | null> = new Promise((resolveExit) => child.once("close", resolveExit));
    let out = "";
    child.stdout.on("data", (c: Buffer | string) => {
      out += typeof c === "string" ? c : c.toString("utf8");
      if (opts.keepAlive && out.includes("\n")) done({ out: out.trim(), pid: must(child.pid), code: null, exited, stop });
    });
    child.on("error", fail);
    child.on("close", (exit) => { done({ out: out.trim(), pid: must(child.pid), code: exit, exited, stop }); });
  });
}

describe("workspaces-o9o.81: a test port is claimed, not probed and released", () => {
  it("RED: a port this process holds is not handed to another test process, even when the OS offers it there", async () => {
    const port = await claimTestPort();
    try {
      const other = await otherProcess(`return await h.claimTestPort({ probe: async () => ${String(port)}, attempts: 3 });`);
      const parsed = JSON.parse(other.out) as { error?: string };
    expect(Object.keys(parsed)).toEqual(["error"]);
    expect(parsed.error).toMatch(/no unclaimed loopback port after 3 offers/);
    } finally { releasePort(port); }
  });

  it("RED: offered a claimed port and then a free one, the other process takes the free one", async () => {
    const held = await claimTestPort();
    try {
      // The second offer is any free port the OS gives: a fixed spare could be claimed by a third test process first (verify-qa, fix 2).
      const other = await otherProcess(`const offers = [${String(held)}]; return await h.claimTestPort({ probe: async () => offers.shift() ?? h.probeFreePort() });`);
      const got = JSON.parse(other.out) as number;
      expect(Number.isInteger(got)).toBe(true);
      expect(got).not.toBe(held);
    } finally { releasePort(held); }
  });

  it("RED: a claim held by another live test process keeps this process off the port", async () => {
    const holder = await otherProcess(`return await h.claimTestPort();`, { keepAlive: true });   // the holder claims a port of its own
    try {
      const port = JSON.parse(holder.out) as number;
      expect(Number.isInteger(port)).toBe(true);
      await expect(claimTestPort({ probe: () => Promise.resolve(port), attempts: 2 })).rejects.toThrow(/no unclaimed loopback port/);
    } finally { holder.stop(); }
  });

  it("a claim whose process is gone is reclaimed", async () => {
    const port = await claimTestPort();   // this process's own claim, taken exclusively: no other process's claim is touched
    makeOwnClaimStale(port);
    try {
      expect(claimPort(port)).toBe(true);
      expect(readFileSync(join(TEST_PORT_CLAIMS_DIR, String(port)), "utf8")).toBe(String(process.pid));
    } finally { releasePort(port); }
  });

  it("two processes racing for one dead claim have exactly one winner", async () => {
    const { p: port, file } = await stagedClaim(neverLivePid());
    const settled = await Promise.allSettled([
      otherProcess(`return h.claimPort(${String(port)});`, { keepAlive: true }),
      otherProcess(`return h.claimPort(${String(port)});`, { keepAlive: true }),
    ]);
    const children = settled.flatMap((r) => r.status === "fulfilled" ? [r.value] : []);
    try {
      expect(children).toHaveLength(2);
      const winners = children.filter((c) => JSON.parse(c.out) === true);
      expect(winners).toHaveLength(1);
      expect(readFileSync(file, "utf8").trim()).toBe(String(must(winners[0]).pid));
    } finally {
      for (const c of children) c.stop();
      rmSync(file, { force: true }); // private fixture directory; the claim is one we staged
    }
  });

  it("a gate left by a killed claimant is visible, skipped, and does not block other ports", async () => {
    const blocked = await claimTestPort();
    const spare = await claimTestPort();
    releasePort(blocked);
    releasePort(spare);
    const gate = join(TEST_PORT_CLAIMS_DIR, `${String(blocked)}.gate`);
    const holder = await otherProcess(`const fs = await import('node:fs'); fs.writeFileSync(${JSON.stringify(gate)}, String(process.pid), { flag: 'wx' }); return true;`, { keepAlive: true });
    try {
      holder.stop();
      await holder.exited;
      expect(readFileSync(gate, "utf8")).toBe(String(holder.pid));
      // Pin zero waiting deterministically (no wall-clock threshold that flakes under host load):
      // on an existing gate, claimPort fails immediately without calling any clock or wait primitive.
      let fakeMs = Date.now();
      let fakePerf = performance.now();
      let fakeNs = process.hrtime.bigint();
      const dateNow = vi.spyOn(Date, "now").mockImplementation(() => { fakeMs += 10_000; return fakeMs; });
      const perfNow = vi.spyOn(performance, "now").mockImplementation(() => { fakePerf += 10_000; return fakePerf; });
      const hrtimeBigint = vi.spyOn(process.hrtime, "bigint").mockImplementation(() => { fakeNs += 10_000_000_000n; return fakeNs; });
      const atomicsWait = vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
      const timerSet = vi.spyOn(globalThis, "setTimeout");
      try {
        expect(claimPort(blocked)).toBe(false);
        expect(dateNow).not.toHaveBeenCalled();
        expect(perfNow).not.toHaveBeenCalled();
        expect(hrtimeBigint).not.toHaveBeenCalled();
        expect(atomicsWait).not.toHaveBeenCalled();
        expect(timerSet).not.toHaveBeenCalled();
      } finally {
        dateNow.mockRestore();
        perfNow.mockRestore();
        hrtimeBigint.mockRestore();
        atomicsWait.mockRestore();
        timerSet.mockRestore();
      }
      const offers = [blocked, spare];
      const got = await claimTestPort({ probe: () => Promise.resolve(must(offers.shift())), attempts: 2 });
      try { expect(got).toBe(spare); } finally { releasePort(got); }
      expect(readFileSync(gate, "utf8")).toBe(String(holder.pid));
    } finally { holder.stop(); rmSync(gate, { force: true }); }
  });

  it("synchronized contenders never both win a dead claim", async () => {
    const rounds = 100;
    const contenders = 20;
    const failures: string[] = [];
    for (let round = 0; round < rounds; round++) {
      const { p: port, file } = await stagedClaim(neverLivePid());
      const gate = join(privateTmp, `go-${String(round)}`);
      const ready = Array.from({ length: contenders }, (_, i) => join(privateTmp, `ready-${String(round)}-${String(i)}`));
      const attempts = ready.map((marker) => otherProcess(
        `const fs = await import('node:fs'); fs.writeFileSync(${JSON.stringify(marker)}, 'ready'); ` +
        `const deadline = Date.now() + 30000; while (!fs.existsSync(${JSON.stringify(gate)})) { ` +
        `if (Date.now() > deadline) throw new Error('barrier timeout'); await new Promise(r => setTimeout(r, 10)); } ` +
        `return h.claimPort(${String(port)});`, { keepAlive: true },
      ));
      try {
        const bound = waitBound(10_000);
        while (!ready.every((marker) => existsSync(marker))) {
          if (bound.expired()) throw waitTimedOut("contenders did not reach the barrier", bound);
          await new Promise((resolveWait) => setTimeout(resolveWait, 10));
        }
        writeFileSync(gate, "go");
        const settled = await Promise.allSettled(attempts);
        const children = settled.flatMap((r) => r.status === "fulfilled" ? [r.value] : []);
        const winners = children.filter((c) => JSON.parse(c.out) === true);
        const owner = existsSync(file) ? readFileSync(file, "utf8").trim() : "missing";
        if (children.length !== contenders || winners.length !== 1 || owner !== String(winners[0]?.pid)) {
          failures.push(`round ${String(round)}: children=${String(children.length)} winners=${String(winners.length)} owner=${owner}`);
        }
      } finally {
        if (!existsSync(gate)) writeFileSync(gate, "go");
        for (const result of await Promise.allSettled(attempts)) if (result.status === "fulfilled") result.value.stop();
        for (const marker of [...ready, gate, file]) rmSync(marker, { force: true });
      }
    }
    console.log(`j793 synchronized race: ${String(rounds)} rounds, ${String(contenders)} contenders, ${String(failures.length)} failing round(s)`);
    expect(failures).toEqual([]);
  }, 300_000);

  // verify-qa FAIL of 33dcd26c0 (fix 1): the reclaim row overwrote <claims>/<port> for a port it had only probed, so it could rewrite a live
  // process's claim. It now makes only its OWN claim stale, and refuses anyone else's.
  it("RED (review): making a claim stale refuses a claim this process does not hold (a live process's claim is left alone)", async () => {
    const holder = await otherProcess(`return await h.claimTestPort();`, { keepAlive: true });   // the holder claims a port of its own
    try {
      const port = JSON.parse(holder.out) as number;
      expect(() => { makeOwnClaimStale(port); }).toThrow(/not this process's claim/);
      expect(readFileSync(join(TEST_PORT_CLAIMS_DIR, String(port)), "utf8")).toBe(String(holder.pid));
    } finally { holder.stop(); }
  });

  // verify-qa FAIL of 49f186f65 (fix 1): a claim was an exclusive open plus a SEPARATE write, and an empty or unparseable claim read as dead.
  // A writer paused between the two left an empty file that a second claimer reclaimed, so both believed they held the port. What a paused
  // (or crashed) writer leaves is reproduced exactly: an empty claim file.
  it("RED (review): an empty claim (a writer between its open and its write) is held, not reclaimed", async () => {
    const { p: port, file } = await stagedClaim("");
    try {
      expect(claimPort(port)).toBe(false);
      expect(readFileSync(file, "utf8")).toBe("");
    } finally { rmSync(file, { force: true }); }
  });

  it("RED (review): claimPort refuses a port that is not a positive integer, and writes no file for it", () => {
    // The claims directory is shared by every test process on the host (an older helper still writes "undefined" there), so the check is that
    // THIS call writes nothing: a name absent before stays absent.
    for (const bad of [undefined, null, Number.NaN, 1.5, -1, 0, "4242"] as unknown[]) {
      const name = join(TEST_PORT_CLAIMS_DIR, String(bad));
      const before = existsSync(name);
      expect(claimPort(bad as number), String(bad)).toBe(false);
      if (!before) expect(existsSync(name), String(bad)).toBe(false);
    }
  });

  it("the census of claim states, each with its answer: absent, own, held-live, held-dead, writing, unparseable (fresh and old)", async () => {
    const aged = (file: string) => { const t = (Date.now() - 10 * 60_000) / 1000; utimesSync(file, t, t); };
    const gone = neverLivePid();
    const holder = await otherProcess(`return await h.claimTestPort();`, { keepAlive: true });
    const live = JSON.parse(holder.out) as number;
    try {
      const absent = await claimFromAbsent();   // absent, then claimed
      expect(claimPort(absent), "own").toBe(false);
      releasePort(absent);
      expect(claimPort(live), "held by a live process").toBe(false);
      const dead = await stagedClaim(gone);
      expect(claimPort(dead.p), "held by a process that is gone").toBe(true);
      releasePort(dead.p);
      const writing = await stagedClaim("");
      expect(claimPort(writing.p), "writing (empty, fresh)").toBe(false);
      const garbled = await stagedClaim("not a pid");
      expect(claimPort(garbled.p), "unparseable, fresh").toBe(false);
      const old = await stagedClaim(""); aged(old.file);
      expect(claimPort(old.p), "empty, older than the grace").toBe(true);
      releasePort(old.p);
      for (const f of [writing.file, garbled.file]) rmSync(f, { force: true });
    } finally { holder.stop(); }
  });

  it("workspaces-cpx: staging survives a claims folder full of dead claims: every offer a port whose claim file holds a pid that is gone", async () => {
    const gone = neverLivePid();
    const port = await claimTestPort();
    const file = join(TEST_PORT_CLAIMS_DIR, String(port));
    writeFileSync(file, gone);   // what a test process killed before its exit hook leaves: its pid, now gone
    expect(readFileSync(file, "utf8"), "premise: a dead claimant's file is on the offered port").toBe(gone);
    try {
      const staged = await stagedClaim("not a pid", () => Promise.resolve(port));
      expect(staged.p).toBe(port);
      expect(readFileSync(staged.file, "utf8")).toBe("not a pid");
      writeFileSync(file, gone);
      const absent = await claimFromAbsent(() => Promise.resolve(port));
      expect(absent).toBe(port);
    } finally { rmSync(file, { force: true }); releasePort(port); }
  });

  it("a claim leaves no temp file behind", async () => {
    const before = new Set(readdirSync(TEST_PORT_CLAIMS_DIR));
    const port = await claimTestPort();
    releasePort(port);
    const left = readdirSync(TEST_PORT_CLAIMS_DIR).filter((f) => !before.has(f) && f.includes(String(process.pid)));
    expect(left).toEqual([]);
  });

  it("a process's claims are dropped when it exits", async () => {
    const other = await otherProcess(`return await h.claimTestPort();`);
    const port = JSON.parse(other.out) as number;
    expect(Number.isInteger(port)).toBe(true);
    expect(existsSync(join(TEST_PORT_CLAIMS_DIR, String(port)))).toBe(false);
  });

  it("this process never takes its own claimed port twice", async () => {
    const port = await claimTestPort();
    try { expect(claimPort(port)).toBe(false); } finally { releasePort(port); }
  });
});

// The census: every place a test (under packages/*/test or scripts/) reads a port from a server it then closes in the same block, so the
// number goes on to something else or must stay refused, goes through helpers/test-ports-core.mjs. Two shapes count (verify-qa review,
// fix 3): nothing but reading the port before the close, or handing the port to a child process (spawn, spawnSync, fork, exec*) before the
// close. A server closed in teardown (afterAll, afterEach, a cleanup list, a returned close()) kept its socket while in use. A server bound
// to a fixed port number is counted too. The census's own fixture text is assembled at runtime so it never matches here.
const LISTEN = "lis" + "ten";
const LISTEN0 = new RegExp(`${LISTEN}\\(\\s*0\\b|${LISTEN}\\(\\s*\\{\\s*port:\\s*0\\b`);
const LISTEN_FIXED = new RegExp(`\\.${LISTEN}\\(\\s*[1-9]\\d{3,4}\\b`);
/** What may sit between the listen and the close of a probe: reading the port, waiting for "listening", checking the address. */
const PROBE_ONLY = /^\s*$|address\(\)|\.port\b|await once\(\s*\w+,\s*"listening"\)|missing fixture address|^\s*\}\)?\)?;?\s*$|^\s*(srv|server|probe|listener|vacant|reservation)\.(once|on)\("error"/;
const HANDOFF = /\b(spawn|spawnSync|fork|execFile|execFileSync|exec|execSync)\(/;
const SAME_BLOCK_CLOSE = /^\s*(await\s+new Promise(<void>)?\(\(\w+\)\s*=>\s*)?\w+\.close\(|^\s*(srv|server|probe|listener|vacant|reservation)\.close\(|^\s*if \(mode === "stopped"\)/;
/** Lines of `source` (1-based) where a port leaves through a listen(0) server closed in the same block, or a server binds a fixed port. */
export function probeThenRelease(source: string): number[] {
  const lines = source.split("\n");
  const hits: number[] = [];
  lines.forEach((line, i) => {
    if (LISTEN_FIXED.test(line)) { hits.push(i + 1); return; }
    if (!LISTEN0.test(line)) return;
    if (line.includes('.close(')) { hits.push(i + 1); return; }   // closed in the listen callback itself
    let handedOn = false;
    for (let j = i + 1; j < Math.min(lines.length, i + 30); j += 1) {
      const next = must(lines[j]);
      if (next.includes('.close(')) { if (SAME_BLOCK_CLOSE.test(next)) hits.push(i + 1); return; }
      if (HANDOFF.test(next)) { handedOn = true; continue; }
      if (handedOn) continue;                       // the rest of the child call, up to the close
      if (!PROBE_ONLY.test(next)) return;           // the server is used before it closes: it kept its socket while in use
    }
  });
  return hits;
}

/** The helper's own probe lines: the only listen(0) servers allowed to close before the number leaves (it claims first). */
const ALLOWED_LINES: { file: string; line: string; why: string }[] = [
  { file: "packages/daemon/test/helpers/test-ports-core.mjs", line: `srv.${LISTEN}(0, "127.0.0.1"`, why: "probeFreePort: the claim is taken before the number leaves" },
];

describe("census: no probe-then-release site outside helpers/test-ports-core.mjs", () => {
  const files = spawnSync("git", ["-C", REPO, "ls-files", "packages/*/test/**", "packages/*/test/*", "scripts/**", "scripts/*"], { encoding: "utf8" }).stdout
    .split("\n").filter((f) => /\.(ts|mts|cts|js|mjs|cjs)$/.test(f));

  it("the detector sees the shapes it is meant to catch (positive controls) and leaves a kept server alone (negative control)", () => {
    const released = ["const srv = createServer();", `srv.${LISTEN}(0, "127.0.0.1", () => {`, "  const port = (srv.address() as AddressInfo).port;", "  srv.close(() => resolve(port));", "});"].join("\n");
    const oneLine = `const p = run("const s=require('node:net').createServer();s.${LISTEN}(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})");`;
    // verify-qa review fix 3: the port handed to a child while the server is still open, then closed in the same block.
    const handedOn = [`await new Promise((r) => server.${LISTEN}(0, "127.0.0.1", r));`, "const port = server.address().port;",
      "const out = spawnSync(process.execPath, [CHILD], {", "  env: { PORT: String(port) },", "});", "await new Promise((r) => server.close(r));"].join("\n");
    const fixed = `await new Promise((r) => foreign.${LISTEN}(45873, "127.0.0.1", r));`;
    const kept = [`await new Promise((r) => server.${LISTEN}(0, "127.0.0.1", r));`, "port = (server.address() as AddressInfo).port;", "});", "afterAll(() => {", "  server.close();", "});"].join("\n");
    const used = [`await new Promise((r) => server.${LISTEN}(0, "127.0.0.1", r));`, "const port = server.address().port;", "const result = await waitForKernelReady(url(port));", "server.close();"].join("\n");
    expect(probeThenRelease(released)).toEqual([2]);
    expect(probeThenRelease(oneLine)).toEqual([1]);
    expect(probeThenRelease(handedOn)).toEqual([1]);
    expect(probeThenRelease(fixed)).toEqual([1]);
    expect(probeThenRelease(kept)).toEqual([]);
    expect(probeThenRelease(used)).toEqual([]);
  });

  it("every early-closed listen(0) server, and every fixed-port server, is the helper's own probe", () => {
    const sites = files.flatMap((f) => {
      const lines = readFileSync(join(REPO, f), "utf8").split("\n");
      return probeThenRelease(lines.join("\n")).map((n) => ({ f, n, text: must(lines[n - 1]) }));
    });
    const listening = files.filter((f) => LISTEN0.test(readFileSync(join(REPO, f), "utf8"))).length;
    expect(files.length, "files read").toBeGreaterThan(1000);
    expect(files.filter((f) => f.startsWith("scripts/")).length, "scripts/ files read").toBeGreaterThan(20);
    expect(listening, "files that listen on port 0 (the population checked)").toBeGreaterThan(100);
    const stray = sites.filter((s) => !ALLOWED_LINES.some((a) => a.file === s.f && s.text.includes(a.line))).map((s) => `${s.f}:${String(s.n)}`);
    expect(stray, `probe-then-release outside the helper: use claimTestPort() (${relative(REPO, HELPER)})`).toEqual([]);
  });
});
