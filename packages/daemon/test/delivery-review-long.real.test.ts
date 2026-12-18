// @gate-subprocess-targets: packages/daemon/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs, packages/daemon/src/adapters/pi-runner.ts, packages/daemon/test/helpers/delivery-daemon.ts, packages/daemon/test/helpers/delivery-relay-delay.cjs, packages/daemon/test/helpers/delivery-relay-pause.cjs, packages/daemon/test/helpers/delivery_seat.py
// Combined delivery-review split: long-message hook/spool, OF-229/OF-243 body confirmation, and multi-part suites.
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HC, until } from "./hc-private-core.js";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";
import { createDeliveryReviewHarness, PAUSE_SHIM, RELAY_OF229, type DeliveryReviewFixture as F } from "./helpers/delivery-review-harness.js";
import { must } from "./helpers/must.js";

describe.skipIf(!HC)("the combined reviews' findings, on a real daemon (long messages)", () => {
  const { core, fixture, daemon, failed, hopSaw, healthSays, state, agent, wait, http } = createDeliveryReviewHarness("drl");

  describe("a long message: a short paste, and the gate hook adds its text", () => {
    // workspaces-9hy: hc's send watches for the turn a prompt starts. A stub that never reports one makes every send in this file wait out hc's
    // start window after the agent already has the text, which took ~5 s of an 8 s wait for a long message's second part. The start comes only
    // once the stub has logged the copy, so when the send returns the log already holds it: the rows that count copies once a message is received rely on that.
    for (const [runtime, flags] of [["codex", []], ["claude-code", []], ["codex", ["hook-crash"]]] as const) {
      it(`${runtime}${flags.length ? ` (${flags.join(", ")})` : ""}: the stub agent starts a turn on the prompt it takes, after logging it, so hc's send sees it start`, async () => {
        const s = fixture([...flags], runtime); await s.launch();
        const sent = await core.client.call<{ started?: boolean | null }>("terminal.send", { terminal: s.address, text: `hello\n[openrig-msg p1:${"a".repeat(16)}]` });
        expect(sent.started).toBe(true);
        expect(agent(s, "p1")).toHaveLength(1);
        // and the agent's own record of the turn: the rollout's user message, or the transcript's taken record (its queue record comes earlier)
        const [file, taken] = runtime === "codex" ? ["rollout.jsonl", '"role": "user"'] : ["transcript.jsonl", '"type": "user"'];
        expect(readFileSync(join(s.dir, file), "utf8")).toContain(taken);
      }, 40_000 * MAX_LOAD_SCALE);
    }

    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    const context = (s: F, id: string) => s.log().filter((l) => l.startsWith(`context ${id} `));
    /** The record lands 48-164 ms after an Enter-alone send at gate load (workspaces-1emw); this is far past that at any load scale. */
    const ENTER_ALONE_RECORD_WAIT_MS = 10_000;
    const spoolFiles = (s: F) => (existsSync(join(s.gateDir, "spool")) ? readdirSync(join(s.gateDir, "spool")) : []);

    it("claude-code, decision 35: with no socket, before the inline wait it is not pasted, health names it at once, and the lane waits behind it", async () => {
      const s = fixture([], "claude-code"); await s.launch();
      daemon(s); await hopSaw(s, "booted");
      s.accept("long", "x".repeat(1500)); s.accept("next");
      await until(() => { failed(s); return s.read("long"); }, (r) => r["message_pause_reason"] === "long_no_socket", "the pause", 20_000);
      await healthSays(s, "too long to paste");
      await wait(1000);
      expect(s.log().filter((l) => l.startsWith("agent") || l.startsWith("unmarked"))).toEqual([]);
      expect(spoolFiles(s)).toEqual([]);
      expect(s.read("long")).toMatchObject({ message_state: "attempting", delivery_state: "pending", message_parts: null });
      expect(s.read("next")["attempts"]).toBe(0);
    }, 60_000 * MAX_LOAD_SCALE);

    it("claude-code: a short message still pastes", async () => {
      const s = fixture([], "claude-code"); await s.launch();
      daemon(s); await hopSaw(s, "booted");
      s.accept("short");
      await state(s, "short", "received");
      expect(agent(s, "short")).toHaveLength(1);
    }, 40_000 * MAX_LOAD_SCALE);

    for (const runtime of ["codex"]) {
      it(`${runtime}: the agent gets the body from the hook, in the turn of a short paste, and that record is the arrival`, async () => {
        const s = fixture([], runtime); await s.launch();
        const body = "x".repeat(1500);
        daemon(s); await hopSaw(s, "booted");
        s.accept("long", body); s.accept("next");
        await state(s, "long", "received");
        const seen = agent(s, "long");
        expect(seen).toHaveLength(1);
        expect(must(seen[0]).length).toBeLessThan(400);
        expect(seen[0]).not.toContain("xxxx");
        expect(context(s, "long")).toEqual([`context long ${sha(body)} 1500`]);
        expect(s.read("long")).toMatchObject({ delivery_state: "delivered", ack_evidence: "gate_seen", message_parts: 1 });
        await hopSaw(s, "claimed next");
        await state(s, "next", "received");
        expect(spoolFiles(s)).toEqual([]);  // its text does not stay on disk
        expect(http(s, `/api/transport/read-message/${encodeURIComponent(s.name)}/long`, undefined, s.name).status).toBe(404);
      }, 60_000 * MAX_LOAD_SCALE);

      it(`${runtime}: a hook that crashed let only the note run: the row stays open though the prompt is on file, and the next attempt carries the body`, async () => {
        const s = fixture(["hook-crash"], runtime); await s.launch();
        const body = "y".repeat(1500);
        daemon(s); await hopSaw(s, "booted");
        s.accept("long", body);
        // workspaces-j9sm: boot before accepting so daemon cold-start does not spend the delivery wait, and do not sleep
        // between attempts against a 300 ms backoff (attempt 2 starts immediately after attempt 1 returns and can settle
        // inside an 800 ms sleep). Sample state until received: a spooled prompt on file must never settle the row without
        // the hook's context, so attempt 2 must carry the body (2 notes + 2 user rollout records, 1 developer context).
        let receivedWithoutBody = 0;
        await until(() => {
          failed(s);
          const v = String(s.read("long")["message_state"]);
          if (v === "received" && context(s, "long").length === 0) receivedWithoutBody += 1;
          return v;
        }, (v) => v === "received" || receivedWithoutBody > 0, "long received", 30_000);
        expect(receivedWithoutBody).toBe(0);
        expect(agent(s, "long")).toHaveLength(2);
        expect(context(s, "long")).toEqual([`context long ${sha(body)} 1500`]);
        const rollout = readFileSync(join(s.dir, "rollout.jsonl"), "utf8").split("\n").filter(Boolean);
        expect(rollout.filter((l) => l.includes('"role": "user"'))).toHaveLength(2);
        expect(rollout.filter((l) => l.includes('"role": "developer"'))).toHaveLength(1);
        expect(s.log().filter((l) => l.startsWith("dropped"))).toEqual([]);
      }, 70_000 * MAX_LOAD_SCALE);
    }

    it("codex, OF-229: a relay killed after its record and before it exits gave the agent only the note, so the row does not read received until the body is on file, and the next attempt carries it", async () => {
      // Real Codex 0.166.0 drops the stdout of a hook that is killed or fails (measured, OF-229), so the text on the relay's stdout was never taken, while the record
      // that makes the row `received` was already on disk. A durable "received" for a body the agent never had is the loss the row's promise forbids.
      const s = fixture(); await s.launch();
      const body = `${"k".repeat(1498)}é😀`;  // 1500 characters, and bytes that differ between UTF-8 and any other encoding the record's hash might use
      s.flag("kill-relay-after-record", PAUSE_SHIM);
      daemon(s, "none", { DELIVERY_BODY_GRACE_MS: "5000" }); await hopSaw(s, "booted");
      s.accept("long", body);
      await until(() => { failed(s); return agent(s, "long"); }, (l) => l.length === 1, "the note ran", 20_000);
      // The record exists (the relay was killed after linking it), the agent has no body yet.
      expect(readdirSync(s.seen).filter((f) => /^[a-f0-9]{64}$/.test(f))).toHaveLength(1);
      expect(context(s, "long")).toEqual([]);
      // From here until the body is in the agent's context, the row must never read received. Sampled every 25 ms; with the fix, `received` needs the body on file,
      // and the stub files it after its context line, so a received row with no context line is exactly the defect.
      let receivedWithoutBody = 0; let lastState = "";
      await until(() => { failed(s); lastState = String(s.read("long")["message_state"]); if (lastState === "received" && context(s, "long").length === 0) receivedWithoutBody += 1; return lastState; }, (v) => v === "received" || receivedWithoutBody > 0, "received", 20_000);  // the grace above is 5 s, long enough that a pump pass inside it always sees the record; the gate's own default is 30 s, which this limit does not wait out
      expect(receivedWithoutBody).toBe(0);
      await wait(800);
      expect(context(s, "long")).toEqual([`context long ${sha(body)} 1500`]);
      expect(agent(s, "long")).toHaveLength(2);
      // OF-243: the first copy's note is plain; the copy sent for want of the text on file says so.
      expect(agent(s, "long")[0]).not.toContain("resent");
      expect(agent(s, "long")[1]).toContain("OpenRig: long message, resent: not confirmed on file. Its text comes");
      expect(JSON.parse(readFileSync(join(s.gateDir, "gate.json"), "utf8"))).toMatchObject({ version: 3 });  // the relay that reads the label declares it
      expect(s.read("long")).toMatchObject({ message_state: "received", delivery_state: "delivered", ack_evidence: "gate_seen" });
      expect(s.log().filter((l) => l.startsWith("dropped"))).toEqual([]);
    }, 90_000 * MAX_LOAD_SCALE);

    it("codex, OF-243 review F1: the OF-229 relay (gate 2) is sent its resend without the label it cannot read, so the text still arrives and the row is received on it", async () => {
      expect(createHash("sha256").update(readFileSync(RELAY_OF229)).digest("hex")).toBe("c5885930c3340188f078f7da21e471fe854c01a9e04c479b7289964b3c337940");  // d05bcda2's relay, unedited
      const s = fixture([], "codex", RELAY_OF229); await s.launch();
      expect(JSON.parse(readFileSync(join(s.gateDir, "gate.json"), "utf8"))).toMatchObject({ version: 2 });
      const body = `${"k".repeat(1498)}é😀`;
      s.flag("kill-relay-after-record", PAUSE_SHIM);
      daemon(s, "none", { DELIVERY_BODY_GRACE_MS: "5000" }); await hopSaw(s, "booted");
      s.accept("long", body);
      await until(() => { failed(s); return agent(s, "long"); }, (l) => l.length === 1, "the note ran", 20_000);
      expect(context(s, "long")).toEqual([]);
      let receivedWithoutBody = 0;
      await until(() => { failed(s); const v = String(s.read("long")["message_state"]); if (v === "received" && context(s, "long").length === 0) receivedWithoutBody += 1; return v; }, (v) => v === "received" || receivedWithoutBody > 0, "received", 20_000);
      expect(receivedWithoutBody).toBe(0);
      await wait(800);
      expect(agent(s, "long")).toHaveLength(2);
      expect(agent(s, "long")[1]).not.toContain("resent");
      expect(context(s, "long")).toEqual([`context long ${sha(body)} 1500`]);  // the text the first copy never carried arrived with the second
      expect(s.log().filter((l) => l.startsWith("dropped"))).toEqual([]);
      expect(s.read("long")).toMatchObject({ message_state: "received", delivery_state: "delivered" });
    }, 90_000 * MAX_LOAD_SCALE);

    it("codex, OF-243: a file that never shows the text is resent three times and then left: the row is received on the record, and health says the text was not found", async () => {
      // The stub does not file the hook's context in its rollout (a path that is wrong for good, or a Codex that records nothing), so no copy is ever confirmed.
      const s = fixture(["no-developer-record"]); await s.launch();
      const body = "n".repeat(1500);
      daemon(s, "none", { DELIVERY_BODY_GRACE_MS: "1000" }); await hopSaw(s, "booted");
      s.accept("long", body);
      await state(s, "long", "received", 60_000);
      await wait(1500);
      expect(agent(s, "long")).toHaveLength(4);  // the first copy and three resends, not a fifth
      expect(agent(s, "long").slice(1).every((l) => l.includes("resent: not confirmed on file"))).toBe(true);
      expect(context(s, "long")).toHaveLength(4);
      await healthSays(s, "could not be found on the agent's file");
      expect(s.read("long")).toMatchObject({ message_state: "received", delivery_state: "delivered" });
    }, 120_000 * MAX_LOAD_SCALE);

    it("past 9000 characters: numbered parts, each its own id and turn, in order, whole, and received only when all are", async () => {
      const s = fixture(); await s.launch();
      const body = Array.from({ length: 20_000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
      daemon(s); await hopSaw(s, "booted");
      s.accept("big", body); s.accept("next");
      await state(s, "big", "received", 40_000);
      const turns = s.log().filter((l) => l.startsWith("context "));
      expect(turns).toEqual([
        `context big.part1of3 ${sha(body.slice(0, 9000))} 9000`,
        `context big.part2of3 ${sha(body.slice(9000, 18_000))} 9000`,
        `context big.part3of3 ${sha(body.slice(18_000))} 2000`,
      ]);
      expect(s.read("big")).toMatchObject({ message_parts: 3, message_parts_done: 3, ack_evidence: "gate_seen" });
      await hopSaw(s, "claimed next");
    }, 70_000 * MAX_LOAD_SCALE);

    it("a part that has not arrived holds the message open, and the parts before it are not sent again", async () => {
      const s = fixture(); await s.launch();
      const body = "z".repeat(10_000);
      s.flag("hook-crash-after", "big.part1of2");
      daemon(s); await hopSaw(s, "booted");
      s.accept("big", body);
      let receivedWithoutPart2 = 0;
      await until(() => {
        failed(s);
        const v = String(s.read("big")["message_state"]);
        if (v === "received" && context(s, "big.part2of2").length === 0) receivedWithoutPart2 += 1;
        return v;
      }, (v) => v === "received" || receivedWithoutPart2 > 0, "big received", 30_000);
      expect(receivedWithoutPart2).toBe(0);
      expect(agent(s, "big.part1of2")).toHaveLength(1);
      expect(context(s, "big.part1of2")).toHaveLength(1);
      expect(agent(s, "big.part2of2")).toHaveLength(2);
      expect(context(s, "big.part2of2")).toHaveLength(1);
    }, 70_000 * MAX_LOAD_SCALE);

    it("staged with its Enter lost, it is finished with Enter alone", async () => {
      const s = fixture(["lose-enter"]); await s.launch();
      // workspaces-1emw: the no-drop count assumes the pump makes no third attempt before the relay records the Enter-alone submit. A retry that
      // outruns the record is by design (the gate drops the repeat) but logs a drop, so after attempt 2 the pump waits longer than any record takes.
      daemon(s, "none", { DELIVERY_TIMING: JSON.stringify({ tickMs: 40, pauseRecheckMs: 80, backoffMs: [300, ENTER_ALONE_RECORD_WAIT_MS, ENTER_ALONE_RECORD_WAIT_MS] }) });
      await hopSaw(s, "booted");
      s.accept("long", "x".repeat(1500));
      await state(s, "long", "received", 30_000);
      // "received" is the relay's record, written before the relay fsyncs the directory and exits; the stub logs what its agent got only after that exit, 10 to 15 ms
      // later on Sparky (OF-228). Enter alone returns at once, so the pump can read the record inside that window. Wait for the turn to end, in its context line
      // or in a drop (a drop is then reported as one, not as a timeout), and only then count: the count is the assertion and stays exact.
      await until(() => s.log().filter((l) => l.startsWith("context long ") || l.startsWith("dropped")), (l) => l.length > 0, "the agent's turn");
      expect(s.log().filter((l) => l.startsWith("dropped"))).toEqual([]);
      expect(context(s, "long")).toHaveLength(1);
    }, 60_000 * MAX_LOAD_SCALE);

    it("security F3: cancelling a long message clears its text from the seat's spool", async () => {
      const s = fixture(["lose-enter"]); await s.launch();
      daemon(s); await hopSaw(s, "booted");
      s.accept("long", "x".repeat(1500), { sender: "lead@r" });
      await until(() => { failed(s); return spoolFiles(s); }, (f) => f.length === 1, "the spool", 20_000);
      // workspaces-kzjz D2: this private daemon holds no token, so a call with no seat identity is refused; the message's own sender cancels it.
      expect(http(s, `/api/transport/cancel-message/${encodeURIComponent(s.name)}/long`, { reason: "no longer wanted" }, "lead@r").status).toBe(200);
      expect(spoolFiles(s)).toEqual([]);
    }, 60_000 * MAX_LOAD_SCALE);

    it("a seat whose relay declared an older gate gets the message whole: a short paste there would lose the text", async () => {
      const s = fixture(); await s.launch();
      writeFileSync(join(s.gateDir, "gate.json"), JSON.stringify({ version: 1 }));
      daemon(s); await hopSaw(s, "booted");
      s.accept("long", "x".repeat(1500));
      await state(s, "long", "received");
      expect(agent(s, "long")[0]).toContain("x".repeat(1500));
      expect(context(s, "long")).toEqual([]);
    }, 60_000 * MAX_LOAD_SCALE);
  });
});
