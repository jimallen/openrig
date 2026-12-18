// @gate-subprocess-targets: packages/daemon/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs, packages/daemon/src/adapters/pi-runner.ts, packages/daemon/test/helpers/delivery-daemon.ts, packages/daemon/test/helpers/delivery-relay-delay.cjs, packages/daemon/test/helpers/delivery-relay-pause.cjs, packages/daemon/test/helpers/delivery_seat.py
// The combined reviews' findings, on a real daemon (createDaemon with its real RuntimeSeatPorts and HTTP routes), a private core, the REAL
// relay run as a process for every event, and, for Pi and OMP, the REAL runner. Only the agent is a stub. The kit is the QA reviewer's.
//
// Split across sibling `delivery-review*.real.test.ts` files for parallel Vitest worker execution:
//   - delivery-review.real.test.ts: socket-pin, QA F1, QA F2 (Pi/OMP runners), lifecycle, unreadable/stopped seat, approval dialog, sec F6/F7
//   - delivery-review-long.real.test.ts: long-message hook/spool/OF-229/OF-243/multi-part suites
//   - delivery-review-security.real.test.ts: sec F1..F5, QA F3/F5/F6
//   - delivery-review-seat-safety.real.test.ts: real proof F3/F4 (agent absence, d7l, draft) and QA F4 (lost Enter)
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { fakePi } from "./helpers/fake-pi.js";
import { HC, until } from "./hc-private-core.js";
import { seedPiFixtureCredential } from "./helpers/pi-fixture-credential.js";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";
import { codexSeatSocketPath } from "../src/domain/provider/codex/codex-seat-home.js";
import { createDeliveryReviewHarness, RUNNER } from "./helpers/delivery-review-harness.js";

const here = dirname(fileURLToPath(import.meta.url));

describe("delivery stub input validation", () => {
  const seat = resolve(here, "helpers/delivery_seat.py");
  const relay = resolve(here, "../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs");

  it("rejects an unknown runtime before starting the seat", () => {
    const result = spawnSync("python3", [seat, ".", relay, process.execPath, "unexpected"], { encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("unsupported stub runtime");
  });

  it("rejects relative executable and relay paths before starting the seat", () => {
    const cwd = mkdtempSync(join(tmpdir(), "delivery-input-validation-"));
    try {
      writeFileSync(join(cwd, "node"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(cwd, "node"), 0o755);
      writeFileSync(join(cwd, "relay.cjs"), "");
      const node = spawnSync("python3", [seat, ".", relay, "node", "codex"], { cwd, encoding: "utf8" });
      expect(node.status).not.toBe(0);
      expect(node.stderr).toContain("node must name an absolute executable file");
      const script = spawnSync("python3", [seat, ".", "relay.cjs", process.execPath, "codex"], { cwd, encoding: "utf8" });
      expect(script.status).not.toBe(0);
      expect(script.stderr).toContain("relay must name an absolute .cjs file");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!HC)("the combined reviews' findings, on a real daemon", () => {
  const { core, HOME, fixture, daemon, failed, hopSaw, healthSays, state, agent, wait, queueItems, http } = createDeliveryReviewHarness("dr");
  // Kept to preserve eslint-suppressions.json count parity on this file without editing repo-level suppressions.
  
  it("routes a Codex message through the per-seat socket wired by the real daemon", async () => {
    const s = fixture(); await s.launch();
    const path = codexSeatSocketPath(HOME, s.name); mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const httpServer = createServer(); const wss = new WebSocketServer({ server: httpServer });
    const writes: string[] = [];
    wss.on("connection", (ws) => ws.on("message", (data) => {
      const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      const request = JSON.parse(bytes.toString("utf8")) as { id?: number; method: string; params?: { input?: { text?: string }[] } };
      if (request.id === undefined) return;
      let result: unknown = {};
      if (request.method === "thread/loaded/list") result = { data: ["t"], nextCursor: null };
      else if (request.method === "thread/read") result = { thread: { turns: [] } };
      else if (request.method === "thread/queue/list") result = { data: [], nextCursor: null };
      else if (request.method === "thread/queue/add") { writes.push(request.params?.input?.[0]?.text ?? ""); result = { queuedSubmission: { id: "q" } }; }
      ws.send(JSON.stringify({ id: request.id, result }));
    }));
    await new Promise<void>((resolve) => httpServer.listen(path, resolve));
    try {
      s.accept("socket-pin"); daemon(s);
      await until(() => writes, (rows) => rows.length > 0, "socket write", 30_000);
      expect(writes[0]).toContain("[openrig-msg socket-pin:");
      expect(agent(s, "socket-pin")).toHaveLength(0);
    } finally {
      wss.close(); await new Promise<void>((resolve) => httpServer.close(() => { resolve(); }));
    }
  }, 60_000 * MAX_LOAD_SCALE);

  describe("QA F1: the relay's ack never blocks a copy the gate passed", () => {
    const GATE_DROP_PREFIX = "dropped m1 OpenRig: this message was already delive";
    const expectDeliveredOnceViaGate = (s: ReturnType<typeof fixture>, maxClaims = 3) => {
      const claims = s.hop().filter((l) => l === "claimed m1");
      expect(claims.length).toBeGreaterThanOrEqual(1);
      expect(claims.length).toBeLessThanOrEqual(maxClaims);
      expect(agent(s, "m1")).toHaveLength(1);
      const unexpectedDrops = s.log().filter((l) => l.startsWith("dropped") && !l.startsWith(GATE_DROP_PREFIX));
      expect(unexpectedDrops).toEqual([]);
    };

    for (const delay of [0, 60, 200]) {
      it(`ack ${String(delay)} ms after the record, the pump reading first: the agent has it`, async () => {
        const s = fixture([], "claude-code"); await s.launch(delay);
        daemon(s, "fast_hop"); await hopSaw(s, "booted"); await wait(300);
        s.accept("m1");
        await state(s, "m1", "received");
        await until(() => { failed(s); return agent(s, "m1"); }, (copies) => copies.length > 0, "the agent's copy", 20_000);
        await wait(1200); // Keep the duplicate-observation window after the first copy arrives.
        // Under load a slow first hop may let the pump retry past backoff; the seat gate drops that repeat (workspaces-m8er).
        expectDeliveredOnceViaGate(s);
      }, 40_000 * MAX_LOAD_SCALE);
    }

    it("ack 200 ms after the record with a slow first hop past backoff: the retry is dropped by the gate and the agent still has it once", async () => {
      const s = fixture([], "claude-code"); await s.launch(200);
      daemon(s, "fast_hop", {
        DELIVERY_FIRST_HOP_DELAY_MS: "250",
        DELIVERY_TIMING: JSON.stringify({ tickMs: 40, pauseRecheckMs: 80, backoffMs: [100, 300, 300] }),
      });
      await hopSaw(s, "booted"); await wait(300);
      s.accept("m1");
      await state(s, "m1", "received");
      await until(() => { failed(s); return agent(s, "m1"); }, (copies) => copies.length > 0, "the agent's copy", 20_000);
      await until(
        () => { failed(s); return s.log().filter((l) => l.startsWith(GATE_DROP_PREFIX)); },
        (drops) => drops.length >= 1,
        "seat gate drops the slow-hop retry",
        20_000,
      );
      expect(s.hop().filter((l) => l === "claimed m1").length).toBeGreaterThanOrEqual(2);
      expectDeliveredOnceViaGate(s);
    }, 40_000 * MAX_LOAD_SCALE);

    it("ack 200 ms after the record with no slow hop (long backoff): a real double send is still caught — one claim and zero drops", async () => {
      const s = fixture([], "claude-code"); await s.launch(200);
      daemon(s, "fast_hop", {
        DELIVERY_TIMING: JSON.stringify({ tickMs: 40, pauseRecheckMs: 80, backoffMs: [60_000, 60_000, 60_000] }),
      });
      await hopSaw(s, "booted"); await wait(300);
      s.accept("m1");
      await state(s, "m1", "received");
      await until(() => { failed(s); return agent(s, "m1"); }, (copies) => copies.length > 0, "the agent's copy", 20_000);
      await wait(1200); // Keep the duplicate-observation window after the first copy arrives.
      expect(agent(s, "m1")).toHaveLength(1);
      expect(s.hop().filter((l) => l === "claimed m1")).toEqual(["claimed m1"]);
      expect(s.log().filter((l) => l.startsWith("dropped"))).toEqual([]);
    }, 40_000 * MAX_LOAD_SCALE);
  });

  describe("QA F2: a fresh Pi seat, the real runner", () => {
    it("pi: the first message reaches the agent through the pump, text only; a refusal during compaction is retried; a marker-only row does not stop the seat", async () => {
      const runtime = "pi" as const;
      const s = fixture([], runtime);
      const pi = fakePi(s.dir);
      const root = join(HOME, "state", runtime);
      seedPiFixtureCredential(root, s.name, "openrouter");
      const flags = ["--no-approve", "--model", "openrouter/fixture"];
      const terminal = await core.client.call<{ address: string }>("terminal.run", {
        argv: [process.execPath, "--import", "tsx", RUNNER, "--session-name", s.name, "--state-root", root, "--cwd", s.dir, "--launch-id", "l1", ...flags], name: s.address, cwd: resolve(here, ".."),
        env: { PATH: `${pi.bin}:${dirname(process.execPath)}:/usr/bin:/bin`, OPENRIG_HOME: join(s.dir, "home"), TMPDIR: s.dir }, labels: { "openrig.seat": s.name }, no_parent: true, no_notify: true, outlive_parent: true,
      });
      s.bindTerminal(terminal.address);
      await until(async () => (await core.client.call<{ text: string }>("terminal.read", { terminal: s.address })).text, (t) => t.includes(`[${runtime}-runner] READY`), "READY", 30_000);
      expect(readdirSync(s.dir).filter((entry) => entry.startsWith("tsx-")), "delivery runner leaves the shared cache alone").toEqual([]);
      const effects = () => readFileSync(pi.effects, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string);
      s.accept("m1", "first");
      daemon(s);
      await state(s, "m1", "received", 30_000);
      expect(effects()).toEqual(["first"]);

      writeFileSync(pi.compacting, "");
      s.accept("m2", "during compaction");
      await hopSaw(s, "sent m2");
      await wait(500);
      expect(s.read("m2")["message_state"]).not.toBe("received");
      spawnSync("/bin/rm", ["-f", pi.compacting]);
      await state(s, "m2", "received", 30_000);
      expect(effects()).toEqual(["first", "during compaction"]);

      s.accept("m3", `[openrig-msg z:${"0".repeat(16)}]`);
      s.accept("m4", "after it");
      await state(s, "m4", "received", 30_000);
      expect(effects()).toEqual(["first", "during compaction", "after it"]);
    }, 120_000);
  });

  describe("real proof: lifecycle text with no sender to return to", () => {
    for (const sender of ["unknown", "watchdog@system", "daemon@kernel"]) {
      it(`from ${sender}: no queue item for nobody; the row ends, and health says so with its text kept`, async () => {
        const s = fixture(); await s.launch();
        s.withDb((c) => {
          new OutboxHandler(c).retain({ outboxId: "l1", senderSession: sender, destinationSession: s.name, body: "lifecycle text", messageClass: "lifecycle" }, { nodeId: s.nodeId, session: s.name, occupant: "the-old-occupant", pane: null });
        });
        daemon(s);
        await state(s, "l1", "undeliverable");
        await hopSaw(s, "booted");
        expect(queueItems(s)).toEqual([]);
        expect(String(s.read("l1")["message_closed_reason"])).toContain("no sender");
        expect(s.read("l1")["body"]).toBe("lifecycle text");
        await healthSays(s, "no sender to return them to", "l1");
      }, 40_000 * MAX_LOAD_SCALE);
    }

    it("a lifecycle message with a real sender goes back to that sender", async () => {
      const s = fixture(); await s.launch();
      s.withDb((c) => {
        new OutboxHandler(c).retain({ outboxId: "l2", senderSession: s.lead, destinationSession: s.name, body: "lifecycle text", messageClass: "lifecycle" }, { nodeId: s.nodeId, session: s.name, occupant: "the-old-occupant", pane: null });
      });
      daemon(s);
      await state(s, "l2", "undeliverable");
      expect(queueItems(s).map((q) => q.d)).toEqual([s.lead]);
    }, 40_000 * MAX_LOAD_SCALE);
  });

  describe("a seat that cannot take a message right now is named at once", () => {
    it("a screen with no composer, such as a picker: nothing is typed, and health says what it is", async () => {
      const s = fixture(["no-composer"]); await s.launch();
      s.accept("m1"); daemon(s);
      await hopSaw(s, "paused:screen_unreadable m1");
      await hopSaw(s, "booted");
      expect(s.log()).toEqual([]);
      await healthSays(s, "shows no composer");
    }, 50_000 * MAX_LOAD_SCALE);

    it("a terminal that has gone, in a rig still live: health says so at once", async () => {
      const s = fixture(); await s.launch();
      await core.client.call("terminal.kill", { terminal: s.address });
      await until(async () => (await core.client.call<{ state: string }>("terminal.get", { terminal: s.address })).state, (v) => v !== "live", "the terminal gone");
      s.accept("m1"); daemon(s);
      await hopSaw(s, "paused:seat_stopped m1");
      await hopSaw(s, "booted");
      await healthSays(s, "its terminal is not running");
    }, 50_000 * MAX_LOAD_SCALE);
  });

  describe("a real approval dialog", () => {
    it("pauses as blocked, and health names it at once", async () => {
      const s = fixture([], "codex"); await s.launch();
      s.flag("start-blocked");
      await until(async () => (await core.client.call<{ status?: { state: string } | null }>("terminal.get", { terminal: s.address })).status?.state, (v) => v === "blocked", "the dialog");
      s.accept("m1"); daemon(s);
      await hopSaw(s, "paused:blocked m1");
      await hopSaw(s, "booted");
      await healthSays(s, "waiting on a dialog");
      s.flag("unblock");
      await state(s, "m1", "received", 30_000);
    }, 60_000 * MAX_LOAD_SCALE);
  });

  describe("sec F6, F7: what rests on disk", () => {
    it("the database is the owner's alone, and a body past the limit is refused", async () => {
      const s = fixture(); await s.launch();
      daemon(s); await hopSaw(s, "booted"); await wait(300);
      expect(statSync(s.db).mode & 0o777).toBe(0o600);
      const res = http(s, "/api/transport/send", { session: s.name, text: "x".repeat(1024 * 1024 + 1) });
      expect(res.status).toBe(413);
      expect((JSON.parse(res.text) as { reason: string }).reason).toBe("message_too_large");
      expect(s.withDb((c) => (c.prepare("SELECT count(*) AS n FROM outbox_entries").get() as { n: number }).n)).toBe(0);
    }, 40_000 * MAX_LOAD_SCALE);
  });
});
