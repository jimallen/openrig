import { execFileSync } from "node:child_process";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireGateLane, GATE_LANE_PORT } from "./gate-lane-lock.mjs";
import { claimTestPort } from "../packages/daemon/test/helpers/test-ports-core.mjs";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


// workspaces-o9o.81: each test's lane port is claimed for this process (helpers/test-ports-core.mjs), not a fixed number another run of this
// file, or anything else on the host, may already hold.
const [PORT_1, PORT_2, PORT_3, PORT_4, PORT_5, PORT_6] = [await claimTestPort(), await claimTestPort(), await claimTestPort(), await claimTestPort(), await claimTestPort(), await claimTestPort()];

// F1 gate-lane (arch d6a6c1db; mechanism (B) bound-localhost-port, desk-concurred): a machine-wide
// kernel-released-on-death mutex. Acquire NON-BLOCKING; gate-vs-gate contention HARD-REFUSES naming the
// holder (pid/started-at); a FOREIGN process on the port with NO holder-info file is FAIL-CLOSED
// ("foreign-holder", load-115). flock(2) is anonymous → a holder-info file is needed under any mechanism.
// workspaces-d3fx: every scratch dir this file makes lives under one root named for the file, removed when the file ends.
const ROOT = mkdtempSync(join(tmpdir(), "gate-lane-lock-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const info = () => join(mkdtempSync(join(ROOT, "gl-")), "holder.json");

test("acquires the lane on a free port + writes holder-info (pid, started-at)", async () => {
  const p = info();
  const a = await acquireGateLane({ port: PORT_1, holderInfoPath: p });
  assert.equal(a.ok, true);
  assert.ok(existsSync(p));
  const h = JSON.parse(readFileSync(p, "utf8"));
  assert.equal(h.pid, process.pid);
  assert.match(h.startedAt, /^\d{4}-\d\d-\d\dT/);
  await a.release();
  assert.equal(existsSync(p), false); // release unlinks the holder-info
});

test("gate-vs-gate contention → HARD-REFUSE naming the holder (pid/started-at), non-blocking", async () => {
  const p = info();
  const a = await acquireGateLane({ port: PORT_2, holderInfoPath: p });
  assert.equal(a.ok, true);
  const b = await acquireGateLane({ port: PORT_2, holderInfoPath: p });
  assert.equal(b.ok, false);
  assert.equal(b.reason, "gate-holder");
  assert.ok(b.holder);
  assert.equal(b.holder.pid, process.pid);
  assert.match(b.holder.startedAt, /^\d{4}-\d\d-\d\dT/);
  await a.release();
});

test("FOREIGN process on the port + NO holder-info → FAIL-CLOSED 'foreign-holder' (load-115)", async () => {
  const p = info(); // holder-info absent
  const foreign = net.createServer();
  await new Promise((r) => foreign.listen(PORT_3, "127.0.0.1", () => r(undefined)));
  try {
    const b = await acquireGateLane({ port: PORT_3, holderInfoPath: p });
    assert.equal(b.ok, false);
    assert.equal(b.reason, "foreign-holder");
  } finally {
    await new Promise((r) => foreign.close(r));
  }
});

test("P2 exclusivity (no SO_REUSEPORT): a second CONCURRENT bind on the same port MUST fail", async () => {
  // Load-bearing: with SO_REUSEPORT both binds would succeed and the mutex would silently vanish.
  const s1 = net.createServer();
  await new Promise((r) => s1.listen(PORT_5, "127.0.0.1", () => r(undefined)));
  const s2 = net.createServer();
  const err = await new Promise((resolve) => {
    s2.once("error", resolve);
    s2.listen(PORT_5, "127.0.0.1", () => resolve(null));
  });
  try {
    assert.ok(err, "second concurrent bind must fail — exclusivity IS the mutex");
    assert.equal(err.code, "EADDRINUSE");
  } finally {
    await new Promise((r) => s1.close(r));
    if (!err) await new Promise((r) => s2.close(r));
  }
});

test("P3: GATE_LANE_PORT is the ONE named lock (numeric, valid range, env-overridable)", () => {
  assert.equal(typeof GATE_LANE_PORT, "number");
  assert.ok(GATE_LANE_PORT > 0 && GATE_LANE_PORT < 65536);
  // NOTE: this test must NOT acquire the DEFAULT port — GATE_LANE_PORT is the real machine lock, so a
  // running gate (which runs this very suite via test:repo) HOLDS it; acquiring it here would EADDRINUSE
  // against the parent gate. acquire-uses-the-passed-port is covered by the explicit-port tests above.
});

test("P4 best-effort: a failed holder-info write does NOT lose the already-held lane (bind is the lock)", async () => {
  // Parent path is a FILE, so the holder-info mkdir/write fails — but the port bind still holds the lane.
  const f = join(mkdtempSync(join(ROOT, "gl-")), "notadir");
  writeFileSync(f, "x");
  const a = await acquireGateLane({ port: PORT_6, holderInfoPath: join(f, "holder.json") });
  assert.equal(a.ok, true); // lane held despite the failed naming-only write
  await a.release();
});

test("release frees the lane (kernel-released) so a subsequent acquire succeeds", async () => {
  const p = info();
  const a = await acquireGateLane({ port: PORT_4, holderInfoPath: p });
  assert.equal(a.ok, true);
  await a.release();
  const b = await acquireGateLane({ port: PORT_4, holderInfoPath: p });
  assert.equal(b.ok, true);
  await b.release();
});

test("gate lock rejects ephemeral and invalid ports before announcing a holder", async () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-lock-invalid-"));
  try {
    for (const port of [0, -1, 65536, 40404.5, NaN, Infinity, "40404"]) {
      const holderInfoPath = join(root, "holder.json");
      const result = await acquireGateLane({ port, holderInfoPath });
      try {
        assert.equal(result.ok, false, `port ${String(port)} must refuse`);
        assert.equal(result.reason, "bind-error");
        assert.match(result.message ?? "", /port/i);
        assert.equal(existsSync(holderInfoPath), false);
      } finally {
        if (result.ok) await result.release();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("configured gate port does not accept a partial numeric prefix", () => {
  const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { GATE_LANE_PORT, acquireGateLane } from ${JSON.stringify(new URL("./gate-lane-lock.mjs", import.meta.url).href)};
    const result = await acquireGateLane({ holderInfoPath: "/unused/openrig-holder.json" });
    if (result.ok) await result.release();
    console.log(JSON.stringify({ finite: Number.isFinite(GATE_LANE_PORT), ok: result.ok, reason: result.reason }));
  `], { env: { ...process.env, OPENRIG_GATE_LANE_PORT: "40404typo" }, encoding: "utf8" });
  assert.deepEqual(JSON.parse(stdout), { finite: false, ok: false, reason: "bind-error" });
});


test("a local probe connection cannot delay gate release", async () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-lock-probe-"));
  const port = await claimTestPort();   // claimed, not probed and released (workspaces-o9o.81)
  const lane = await acquireGateLane({ port, holderInfoPath: join(root, "holder.json") });
  assert.equal(lane.ok, true);
  const client = net.connect(port, "127.0.0.1");
  client.on("error", () => {});
  let release;
  let timer;
  try {
    await new Promise((resolve, reject) => {
      client.once("connect", resolve);
      client.once("error", reject);
    });
    release = lane.release();
    const completed = await Promise.race([
      release.then(() => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), 500); }),
    ]);
    assert.equal(completed, true, "an idle local connection must not keep the mutex owner alive");
    const next = await acquireGateLane({ port, holderInfoPath: join(root, "holder.json") });
    assert.equal(next.ok, true);
    if (next.ok) await next.release();
  } finally {
    clearTimeout(timer);
    client.destroy();
    await (release ?? lane.release());
    rmSync(root, { recursive: true, force: true });
  }
});
