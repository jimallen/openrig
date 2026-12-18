// @gate-subprocess-targets: packages/cli/src/index.ts, packages/daemon/src/index.ts
// Seat Messaging S1, invariant 1 on a real daemon and a private hc core: a daemon killed in the middle of a send leaves the message's row.
// Before S1 the row was written after the send returned, so the kill left nothing at all. The kill lands while `/send` is unanswered,
// which is what makes it mid-send: an answered request fails the test. An in-flight direct attempt has custody in `sending`; after
// restart its outcome is indeterminate, so reconciliation preserves the id and does not retry an uncertain delivery.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { type HermeticScaffold } from "./helpers/hermetic-env.js";
import { installTrustedScenario, prepareTrustedHermeticEnv } from "./helpers/trusted-scaffold.js";
import { runRig, spawnScenarioDaemon, type ScenarioDaemon } from "./helpers/scenario-daemon.js";
import { findHc, startHcScratch, type HcScratch } from "./helpers/hc-scratch.js";
import { identityOf, sameProcess, waitNotSame } from "./helpers/orphan-reaper.js";
import { startHcSendBarrier } from "./helpers/hc-send-barrier.js";
import { must } from "./helpers/must.js";

const here = dirname(fileURLToPath(import.meta.url));
const rigBin = resolve(here, "../../cli/dist/bin-wrapper.js");
const library = resolve(here, "../../test-system/scenarios");
const TARGET = "dev-qa@dev-pair-stub";

describe.runIf(findHc() !== null)("a daemon killed mid-send", () => {
  let core: HcScratch | undefined;
  let scaffold: HermeticScaffold | undefined;
  let daemon: ScenarioDaemon | undefined;
  let barrier: Awaited<ReturnType<typeof startHcSendBarrier>> | undefined;
  const dbPath = () => join(must(scaffold).stateDir, "scenario.db");
  const rowOf = (id: string) => {
    const db = new Database(dbPath(), { readonly: true, fileMustExist: true });
    try {
      return db.prepare("SELECT * FROM outbox_entries WHERE outbox_id = ?").get(id) as
        { outbox_id: string; destination_session: string; body: string; delivery_state: string; message_state: string | null; attempts: number; ack_evidence: string | null } | undefined;
    } finally { db.close(); }
  };

  beforeAll(async () => {
    core = startHcScratch();
    const barrierPath = join(core.root, "barrier.sock");
    barrier = await startHcSendBarrier(barrierPath, core.socketPath);
    scaffold = prepareTrustedHermeticEnv({ baseEnv: { PATH: process.env["PATH"], TERM: "xterm-256color" } });
    Object.assign(scaffold.env, { HC_SESSION: core.session, XDG_RUNTIME_DIR: core.env["XDG_RUNTIME_DIR"], HC_SOCKET: barrierPath });
    daemon = await spawnScenarioDaemon(scaffold, { rigBin });
    mkdirSync(join(scaffold.root, "cwd"), { recursive: true });
    const up = await runRig(["up", installTrustedScenario(scaffold, join(library, "dev-pair-stub.yaml")), "--cwd", join(scaffold.root, "cwd"), "--json", "--yes"], daemon.readEnv, rigBin, 120_000);
    expect(up.code, JSON.stringify(up)).toBe(0);
  }, 180_000);

  afterAll(async () => {
    try {
      if (daemon) await runRig(["down", "dev-pair-stub", "--json", "--force"], daemon.readEnv, rigBin, 60_000).catch(() => undefined);
    } finally {
      try { if (daemon) await daemon.stop(); else scaffold?.cleanup(); } finally { try { await barrier?.close(); } finally { core?.cleanup(); } }
    }
  }, 90_000);

  it("shows that seeing a row before a response does not hold the send open", async () => {
    const id = `control-${randomUUID()}`;
    const activeBarrier = must(barrier);
    const activeDaemon = must(daemon);
    activeBarrier.arm(id);
    let answered: string | null = null;
    const send = fetch(`${activeDaemon.baseUrl}/api/transport/send`, {
      method: "POST", headers: { "content-type": "application/json", "x-openrig-session": "dev-impl@dev-pair-stub" },
      body: JSON.stringify({ session: TARGET, text: `control ${id}`, deliveryId: id }),
    }).then(async (res) => { answered = `${String(res.status)} ${await res.text()}`; });
    await expect.poll(() => activeBarrier.held(), { timeout: 30_000, interval: 5 }).toBe(true);
    expect(rowOf(id)).toMatchObject({ delivery_state: "sending", message_state: "attempting" });
    expect(answered).toBeNull();
    activeBarrier.release();
    await send;
    expect(answered).toMatch(/^200 /);
  }, 120_000);

  it("keeps the in-flight row under its id and reconciles the uncertain attempt on restart", async () => {
    const id = `crash-${randomUUID()}`;
    const body = `row first ${id}`;
    const activeBarrier = must(barrier);
    const activeDaemon = must(daemon);
    const activeScaffold = must(scaffold);
    activeBarrier.arm(id);
    const pid = (JSON.parse(readFileSync(join(activeScaffold.openrigHome, "daemon.json"), "utf8")) as { pid: number }).pid;
    const identity = identityOf(pid);
    if (!identity) throw new Error("the private daemon's process identity is unavailable");

    // Hold the exact HC send at the private proxy; observing the row alone does not stop the send from completing before the kill.
    let answered: string | null = null;
    const send = fetch(`${activeDaemon.baseUrl}/api/transport/send`, {
      method: "POST", headers: { "content-type": "application/json", "x-openrig-session": "dev-impl@dev-pair-stub" },
      body: JSON.stringify({ session: TARGET, text: body, deliveryId: id }),
    }).then(async (res) => { answered = `${String(res.status)} ${await res.text()}`; }, () => undefined);

    await expect.poll(() => activeBarrier.held(), { timeout: 30_000, interval: 5 }).toBe(true);
    const left = { outbox_id: id, destination_session: TARGET, body, delivery_state: "sending", message_state: "attempting", attempts: 1, ack_evidence: null };
    expect(rowOf(id)).toMatchObject(left);
    expect(answered, "the send must still be in flight when the daemon dies").toBeNull();
    expect(identityOf(pid), "still the daemon we started").toEqual(identity);
    process.kill(pid, "SIGKILL");
    await waitNotSame([identity], 10_000);
    expect(sameProcess(identity), "the private daemon has exited").toBe(false);
    await send;
    expect(answered, "the daemon died before it answered").toBeNull();

    expect(rowOf(id)).toMatchObject(left);

    await activeDaemon.restart();
    await expect.poll(() => rowOf(id), { timeout: 30_000, interval: 50 }).toMatchObject({ ...left, delivery_state: "indeterminate", message_state: null, ack_evidence: "crash_reconciled" });
  }, 120_000);
});
