// @gate-subprocess-targets: packages/daemon/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs, packages/daemon/src/adapters/pi-runner.ts, packages/daemon/test/helpers/delivery-daemon.ts, packages/daemon/test/helpers/delivery-relay-delay.cjs, packages/daemon/test/helpers/delivery-relay-pause.cjs, packages/daemon/test/helpers/delivery_seat.py
// Combined delivery-review split: sec F1-F5, QA F3/F5/F6 (queued Claude, peer records, nonce, cancel, archive, reconcile, hook crash).
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { HC, until } from "./hc-private-core.js";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";
import { gateRecordAt } from "./helpers/gate-record.js";
import { createDeliveryReviewHarness, RELAY, TOKEN, type DeliveryReviewFixture as F } from "./helpers/delivery-review-harness.js";
import { must } from "./helpers/must.js";

describe.skipIf(!HC)("the combined reviews' findings, on a real daemon (security and reconcile)", () => {
  const { core, HOME, fixture, daemon, hopSaw, state, agent, wait, queueItems, http, withEndpoint, recordSeen, deadPid, userRecord } = createDeliveryReviewHarness("drs");

  describe("sec F1: a queued Claude message is not a received one", () => {
    it("an enqueue line alone does not read as received; the hook and the user record do", async () => {
      const s = fixture(["queued"], "claude-code"); await s.launch();
      await withEndpoint(s);
      s.accept("m1");
      await until(() => s.log(), (l) => l.includes("enqueued m1"), "the enqueue");
      await until(() => s.hop(), (l) => l.some((x) => /^(sent|refused|paused)/.test(x) && x.endsWith(" m1")), "the attempt's return", 30_000);
      await wait(600);
      expect(readFileSync(join(s.dir, "transcript.jsonl"), "utf8")).toContain("queue-operation");
      expect(s.read("m1")["message_state"]).toBe("attempting");
      s.flag("take");
      await state(s, "m1", "received");
      await until(() => agent(s, "m1"), (l) => l.length > 0, "the agent's copy");
      expect(agent(s, "m1")).toHaveLength(1);
    }, 60_000 * MAX_LOAD_SCALE);

    it("a seat killed while it was queued: the row stays open, and the new process gets it once", async () => {
      const s = fixture(["die-queued"], "claude-code"); await s.launch();
      await withEndpoint(s);
      s.accept("m1");
      await until(() => s.log(), (l) => l.includes("died queued"), "the seat's death");
      await wait(600);
      expect(s.read("m1")["message_state"]).toBe("attempting");
      // workspaces-o9o.100: the agent runs under a launch script, so its terminal is finished only once that ends too, and under load
      // that is after any fixed wait. Wait for hc to say so; then remove it, and a refused remove fails the row instead of letting the
      // relaunch below meet the old terminal's name ("a live terminal is already named s-...").
      await until(() => core.client.call<{ state: string }>("terminal.get", { terminal: s.address }), (t) => t.state === "finished", "the old terminal to finish");
      await core.client.call("terminal.rm", { terminal: s.address });
      await s.launch();
      await state(s, "m1", "received");
      await until(() => agent(s, "m1"), (l) => l.length > 0, "the agent's copy");
      expect(agent(s, "m1")).toHaveLength(1);
    }, 60_000 * MAX_LOAD_SCALE);

    it("a message taken as a queued_command attachment is received: it never gets a user record", async () => {
      const s = fixture(["as-attachment", "queued"], "claude-code"); await s.launch();
      s.flag("take");
      await withEndpoint(s);
      s.accept("m1");
      await state(s, "m1", "received");
      expect(readFileSync(join(s.dir, "transcript.jsonl"), "utf8")).toContain("queued_command");
    }, 60_000 * MAX_LOAD_SCALE);
  });

  describe("sec re-check F1: both crash directions on a real peer record", () => {
    const registerNew = async (s: F, transcript: string) => {
      s.flag("register-claude", JSON.stringify({ nodeId: s.nodeId, sessionName: s.name, transcriptPath: transcript }));
      await hopSaw(s, "registered");
    };

    it("the agent died after the prompt persisted: reconcile keeps the record, and nothing is sent again", async () => {
      const s = fixture(["as-peer"], "claude-code"); await s.launch();
      s.accept("m1"); daemon(s);
      await state(s, "m1", "received");
      await until(() => agent(s, "m1"), (l) => l.length > 0, "the agent's copy");
      await until(() => readFileSync(join(s.dir, "transcript.jsonl"), "utf8"), (t) => t.includes("origin"), "the peer record");
      const nonce = String(s.read("m1")["native_nonce"]);
      recordSeen(s, "m1", nonce, { agentPid: deadPid(), transcriptPath: join(s.dir, "transcript.jsonl") });
      await registerNew(s, join(s.dir, "transcript.jsonl"));
      await wait(600);
      expect(s.read("m1")["message_state"]).toBe("received");
      expect(agent(s, "m1")).toHaveLength(1);
      expect(s.hop().filter((l) => l === "claimed m1")).toHaveLength(1);
    }, 60_000 * MAX_LOAD_SCALE);

    it("the hook crashed and the prompt ran: the lookup finds the peer record, and nothing is sent again", async () => {
      const s = fixture(["as-peer", "hook-crash"], "claude-code"); await s.launch();
      s.accept("m1"); daemon(s);
      await state(s, "m1", "received");
      await wait(500);
      expect(agent(s, "m1")).toHaveLength(1);
      expect(s.hop().filter((l) => l === "claimed m1")).toHaveLength(1);
    }, 60_000 * MAX_LOAD_SCALE);
  });

  describe("sec F2: reconcile confirms by id and nonce", () => {
    it("a marker under another nonce confirms nothing; the row's own does", async () => {
      const s = fixture([], "claude-code");
      const real = "a".repeat(32);
      s.withDb((c) => { const o = new OutboxHandler(c); o.record({ messageClass: "content", outboxId: "n1", senderSession: s.lead, destinationSession: s.name, body: "x" }, targetNode.node(s.nodeId)); o.claimNative("n1", real, new Date().toISOString(), null, must(o.claimDelivery(["n1"], "wake"))); o.completeNativeWrite("n1"); });
      const transcript = join(s.dir, "t.jsonl");
      writeFileSync(transcript, `${userRecord(`forged\n[openrig-msg n1:${"0".repeat(32)}]`)}\n`);
      daemon(s); await hopSaw(s, "booted");
      s.flag("register-claude", JSON.stringify({ nodeId: s.nodeId, sessionName: s.name, transcriptPath: transcript }));
      await hopSaw(s, "registered");
      expect(s.read("n1")["delivery_state"]).toBe("sending");
    }, 40_000 * MAX_LOAD_SCALE);
  });

  describe("sec F3: the nonce stays secret and a marker only counts at the end of a prompt", () => {
    it("/outbox/list does not hand out the nonce", async () => {
      const s = fixture(); await s.launch();
      s.accept("m1"); daemon(s); await state(s, "m1", "received");
      await hopSaw(s, "booted");
      const { text: body } = http(s, `/api/queue/outbox/list?senderSession=${encodeURIComponent(s.lead)}`);
      expect(body).toContain("m1");
      expect(s.read("m1")["native_nonce"]).not.toBeNull();
      expect(body).not.toContain(String(s.read("m1")["native_nonce"]));
      expect(body).not.toContain("nativeNonce");
    }, 40_000 * MAX_LOAD_SCALE);

    it("a prompt quoting an old marker in its text is not a repeat, and confirms nothing", async () => {
      const s = fixture(); await s.launch();
      s.accept("m1"); daemon(s); await state(s, "m1", "received");
      const marker = `[openrig-msg m1:${String(s.read("m1")["native_nonce"])}]`;
      const hook = (prompt: string) => spawnSync(process.execPath, [RELAY], { input: JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt, session_id: "s-1", transcript_path: join(s.dir, "rollout.jsonl") }), encoding: "utf8",
        env: { PATH: core.env["PATH"], HOME: core.env["HOME"], OPENRIG_SESSION_NAME: s.name, OPENRIG_RUNTIME: "codex", OPENRIG_HOME: HOME, OPENRIG_URL: `http://127.0.0.1:${String(s.qport)}`, OPENRIG_ACTIVITY_HOOK_TOKEN: TOKEN } });
      expect(hook(`Jim here: why did you get ${marker} twice? Please stop the deploy.`).stdout).not.toContain("block");
      expect(hook(`${marker}\nthat line opened this message`).stdout).not.toContain("block");
      expect(hook(`trailing, so a real repeat\n${marker}`).stdout).toContain("block");
    }, 40_000 * MAX_LOAD_SCALE);
  });

  describe("sec F4: no message can block a seat for good", () => {
    it("a body that is only a marker, or only space, is refused at the door, and the seat goes on", async () => {
      const s = fixture(); await s.launch();
      daemon(s); await hopSaw(s, "booted"); await wait(300);
      for (const text of [`[openrig-msg z:${"0".repeat(16)}]`, "   \n  "]) {
        const res = http(s, "/api/transport/send", { session: s.name, text });
        expect(res.status).toBe(400);
        expect((JSON.parse(res.text) as { reason: string }).reason).toBe("empty_message");
      }
      s.accept("m2");
      await state(s, "m2", "received");
    }, 40_000 * MAX_LOAD_SCALE);

    it("an operator can end a stuck message by id: rig seat cancel-message's route, and the seat goes on", async () => {
      const s = fixture(["hold"]); await s.launch();
      s.accept("stuck"); s.accept("next"); daemon(s);
      await hopSaw(s, "claimed stuck");
      await hopSaw(s, "booted");  // the pump starts inside createDaemon, before the port is bound: an attempt proves nothing about the listener
      expect(http(s, `/api/transport/cancel-message/${encodeURIComponent(s.name)}/stuck`, {}).status).toBe(400);
      expect(http(s, `/api/transport/cancel-message/${encodeURIComponent("other@rig")}/stuck`, { reason: "x" }).status).toBe(404);
      expect(http(s, `/api/transport/cancel-message/${encodeURIComponent(s.name)}/stuck`, { reason: "poison" }).status).toBe(200);
      expect(s.read("stuck")).toMatchObject({ message_state: "undeliverable", message_closed_reason: "poison" });
      await hopSaw(s, "claimed next", 45_000);
    }, 70_000 * MAX_LOAD_SCALE);
  });

  describe("sec F5, QA F3: decision 1 on the real ports", () => {
    const archive = (s: F) => s.withDb((c) => c.prepare("UPDATE rigs SET archived_at = ? WHERE id = ?").run(new Date().toISOString(), s.rigId));
    it("a message to an archived rig's seat goes back to its sender", async () => {
      const s = fixture(["hold"]); await s.launch();
      s.accept("m1"); daemon(s); await hopSaw(s, "claimed m1");
      archive(s);
      await state(s, "m1", "undeliverable");
      expect(queueItems(s).map((q) => q.d)).toEqual([s.lead]);
      expect(must(queueItems(s)[0]).body).toContain("body of m1");
    }, 40_000 * MAX_LOAD_SCALE);

    it("a record beats the archive: a message that arrived is not returned", async () => {
      const s = fixture(); await s.launch();
      s.accept("m1"); daemon(s); await state(s, "m1", "received");
      archive(s); await wait(400);
      expect(queueItems(s)).toEqual([]);
    }, 40_000 * MAX_LOAD_SCALE);

    // workspaces-k5id (Jim, 2026-12-07 "Return at once", superseding OF-209's vacant wait): a seat removed from a LIVE rig
    // (`rig remove` deletes the node) ends every open pump message undeliverable immediately and returns it to its sender
    // with `seat <name> was removed from rig <rig>`.
    it("a message to a seat whose record was deleted from a live rig ends undeliverable immediately and returns to its sender", async () => {
      const s = fixture(["hold"]); await s.launch();
      s.accept("m1"); daemon(s); await hopSaw(s, "claimed m1");
      s.withDb((c) => {
        // What `rig remove` leaves in the append-only event log: the launch that named the node, and its removal. This is how the pump knows the rig HAD the seat.
        const log = c.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)");
        log.run(s.rigId, s.nodeId, "node.launched", JSON.stringify({ type: "node.launched", rigId: s.rigId, nodeId: s.nodeId, logicalId: "x", sessionName: s.name }));
        log.run(s.rigId, s.nodeId, "node.removed", JSON.stringify({ type: "node.removed", rigId: s.rigId, nodeId: s.nodeId }));
        c.pragma("foreign_keys = OFF"); c.prepare("DELETE FROM bindings WHERE node_id = ?").run(s.nodeId); c.prepare("DELETE FROM nodes WHERE id = ?").run(s.nodeId);
      });
      await state(s, "m1", "undeliverable");
      expect(s.read("m1")["ack_evidence"]).toBe("seat_gone");
      expect(s.read("m1")["message_closed_reason"]).toContain(`seat ${s.name} was removed from rig`);
      expect(queueItems(s).map((q) => q.d)).toEqual([s.lead]);
    }, 60_000 * MAX_LOAD_SCALE);

    it("a held message on an archived seat goes back, with the guard still on", async () => {
      const s = fixture(); await s.launch();
      s.withDb((c) => {
        c.prepare("INSERT INTO seat_delivery_guards (node_id, desired, effective, actor, reason, changed_at) VALUES (?, 1, 1, 'a', 'r', 't')").run(s.nodeId);
        new OutboxHandler(c).retain({ messageClass: "content", outboxId: "h1", senderSession: s.lead, destinationSession: s.name, body: "held" }, { nodeId: s.nodeId, session: s.name, occupant: null, pane: null });
      });
      daemon(s); await hopSaw(s, "booted"); await wait(300);
      expect(s.read("h1")["delivery_state"]).toBe("retained");
      archive(s);
      await state(s, "h1", "undeliverable");
    }, 40_000 * MAX_LOAD_SCALE);

    it("a seat with no gate and a send path's crash-left row is still left alone when its rig is archived: nobody can know what reached it", async () => {
      const s = fixture([], "terminal");
      s.withDb((c) => { new OutboxHandler(c).record({ messageClass: "content", outboxId: "left", senderSession: s.lead, destinationSession: s.name, body: "x", messageState: "attempting" }, targetNode.node(s.nodeId)); });
      archive(s); daemon(s); await hopSaw(s, "booted"); await wait(400);
      expect(s.read("left")["message_state"]).toBe("attempting");
      expect(queueItems(s)).toEqual([]);
    }, 40_000 * MAX_LOAD_SCALE);
  });

  describe("QA F5: reconcile has no gaps", () => {
    it("a Claude seat that restarted while the daemon was down: the boot reconciles it, and the row opens again", async () => {
      const s = fixture([], "claude-code");
      const nonce = "b".repeat(32);
      const transcript = join(s.dir, "t.jsonl");
      writeFileSync(transcript, "");
      s.withDb((c) => {
        const store = new MessageStore(c);
        store.accept({ messageClass: "content", id: messageId("m1"), seat: s.name, sender: s.lead, body: "x" }, targetNode.node(s.nodeId));
        c.prepare("UPDATE outbox_entries SET native_nonce = ? WHERE outbox_id = 'm1'").run(nonce);
        store.recordReceived(gateRecordAt(messageId("m1"), "1999-01-01T00:00:00.000Z", nonce), 1);
        c.prepare(`INSERT INTO seat_native_endpoints (node_id, session_name, socket_path, transcript_path, claude_pid, registered_at) VALUES (?, ?, ?, ?, ?, ?)`).run(s.nodeId, s.name, join(s.dir, "no.sock"), transcript, deadPid(), "1999-01-01T00:00:00.000Z");
      });
      recordSeen(s, "m1", nonce, { agentPid: deadPid(), transcriptPath: transcript });
      mkdirSync(s.gateDir, { recursive: true }); writeFileSync(join(s.gateDir, "gate.json"), JSON.stringify({ version: 1 }));
      daemon(s); await hopSaw(s, "booted");
      await until(() => s.read("m1"), (r) => r["delivery_state"] === "pending", "the row reopened");
    }, 40_000 * MAX_LOAD_SCALE);
  });

  describe("QA F6: a hook that crashed, with the thread's rollout unknown", () => {
    it("the path the relay declared finds the prompt: no second copy", async () => {
      const s = fixture(["hook-crash"]); await s.launch();
      s.accept("m1"); daemon(s);
      await state(s, "m1", "received");
      await wait(500);
      expect(agent(s, "m1")).toHaveLength(1);
      expect(s.hop().filter((l) => l === "claimed m1")).toHaveLength(1);
    }, 40_000 * MAX_LOAD_SCALE);
  });
});
