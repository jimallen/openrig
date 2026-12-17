import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileRetiredTargetReceipts } from "./helpers/retired-target-receipts.js";
import { HookSeenStore, seatGateFolder } from "../src/adapters/hook-seen-store.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { instantOf, parseInstant } from "../src/domain/time-values.js";
import { piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { seatGateLogPath } from "../src/adapters/seat-gate-store.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe("retired target receipt evidence", () => {
  it("treats a missing hook gate as unknown", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "retired-receipt-")); roots.push(root);
    const seat = "dev-test@rig";
    const row = { id: messageId("message-1"), seat, nonce: "nonce", gateFamily: "hook" as const,
      attempted: true, writeUncertain: false, admittedAt: instantOf(new Date()) };
    const receipts = fileRetiredTargetReceipts(new HookSeenStore(root, systemClock), root);
    expect(receipts.receiptOf(row).kind).toBe("unknown");
  });
  it("treats a hook fail-open transcript marker as received", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "retired-receipt-")); roots.push(root);
    const seat = "dev-test@rig";
    const row = { id: messageId("message-1"), seat, nonce: "1234567890abcdef", gateFamily: "hook" as const,
      attempted: true, writeUncertain: false, admittedAt: instantOf(new Date()) };
    const receipts = fileRetiredTargetReceipts(new HookSeenStore(root, systemClock), root);
    const folder = path.join(root, seatGateFolder(seat));
    fs.mkdirSync(folder, { recursive: true });
    const transcript = path.join(root, "transcript.jsonl");
    fs.writeFileSync(transcript, `${JSON.stringify({ type: "user", message: { role: "user", content: `hello\n[openrig-msg message-1:${row.nonce}]` } })}\n`);
    fs.writeFileSync(path.join(folder, "gate.json"), JSON.stringify({ version: 1, transcriptPath: transcript }));
    expect(receipts.receiptOf(row).kind).toBe("received");
  });
  it("reads Codex user rollout markers, rejects a forged nonce, and requires the declared file", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "retired-receipt-")); roots.push(root);
    const seat = "dev-test@rig";
    const row = { id: messageId("message-1"), seat, nonce: "1234567890abcdef", gateFamily: "hook" as const,
      attempted: true, writeUncertain: false, admittedAt: instantOf(new Date()) };
    const folder = path.join(root, seatGateFolder(seat)); fs.mkdirSync(folder, { recursive: true });
    const rollout = path.join(root, "rollout.jsonl");
    fs.writeFileSync(path.join(folder, "gate.json"), JSON.stringify({ version: 1, transcriptPath: rollout }));
    const receipts = fileRetiredTargetReceipts(new HookSeenStore(root, systemClock), root);
    expect(receipts.receiptOf(row).kind).toBe("unknown");
    fs.writeFileSync(rollout, `${JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `hello\n[openrig-msg message-1:${row.nonce}]` }] } })}\n`);
    expect(receipts.receiptOf(row).kind).toBe("received");
    expect(receipts.receiptOf({ ...row, nonce: "fedcba0987654321" }).kind).toBe("absent");
  });
  it("preserves a matching receipt after the target is gone", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "retired-receipt-")); roots.push(root);
    const store = new HookSeenStore(root, systemClock);
    const row = { id: messageId("message-1"), seat: "dev-test@rig", nonce: "nonce", gateFamily: "hook" as const,
      attempted: true, writeUncertain: false, admittedAt: instantOf(new Date()) };
    store.markReceived(row.seat, { id: row.id, nonce: row.nonce });
    const receipts = fileRetiredTargetReceipts(store, root);
    expect(receipts.receiptOf(row).kind).toBe("received");
    expect(receipts.receiptOf({ ...row, nonce: "wrong" }).kind).toBe("unknown");
  });

  it("keeps missing, uncertain and expired evidence distinct from absence", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "retired-receipt-")); roots.push(root);
    const receipts = fileRetiredTargetReceipts(new HookSeenStore(root, systemClock), root, { now: () => parseInstant("2026-12-12T00:00:00.000Z") });
    const row = { id: messageId("message-1"), seat: "dev-test@rig", nonce: "nonce", gateFamily: "hook" as const,
      attempted: true, writeUncertain: false, admittedAt: parseInstant("2026-12-11T00:00:00.000Z") };
    expect(receipts.receiptOf(row).kind).toBe("unknown");
    expect(receipts.receiptOf({ ...row, gateFamily: null }).kind).toBe("unknown");
    expect(receipts.receiptOf({ ...row, gateFamily: "pi" }).kind).toBe("unknown");
    expect(receipts.receiptOf({ ...row, writeUncertain: true }).kind).toBe("unknown");
    expect(receipts.receiptOf({ ...row, admittedAt: parseInstant("2026-11-01T00:00:00.000Z") }).kind).toBe("unknown");
    expect(receipts.receiptOf({ ...row, admittedAt: null }).kind).toBe("unknown");
    expect(receipts.receiptOf({ ...row, gateFamily: "pi", attempted: false }).kind).toBe("absent");
    expect(receipts.receiptOf({ ...row, gateFamily: null, nonce: null, attempted: false }).kind).toBe("absent");
    expect(receipts.receiptOf({ ...row, nonce: null, attempted: false, writeUncertain: true }).kind).toBe("unknown");
  });

  it("does not clear an unconfirmed long-body record", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "retired-receipt-")); roots.push(root);
    const row = { id: messageId("message-1"), seat: "dev-test@rig", nonce: "nonce", gateFamily: "hook" as const,
      attempted: true, writeUncertain: false, admittedAt: instantOf(new Date()) };
    const dir = path.join(root, seatGateFolder(row.seat), "seen"); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, createHash("sha256").update(`${row.id}:${row.nonce}`).digest("hex"));
    const content = JSON.stringify({ id: row.id, nonce: row.nonce, recordedAt: row.admittedAt, via: "hook", durable: false,
      agentPid: null, transcriptPath: null, bodySha256: "a".repeat(64) });
    fs.writeFileSync(file, content);
    expect(fileRetiredTargetReceipts(new HookSeenStore(root, systemClock), root).receiptOf(row).kind).toBe("unknown");
    expect(fs.readFileSync(file, "utf8")).toBe(content);
  });

  it("uses the final Pi log state and treats an in-flight intent as unknown", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "retired-receipt-")); roots.push(root);
    const row = { id: messageId("message-1"), seat: "dev-test@rig", nonce: "nonce", gateFamily: "pi" as const,
      attempted: true, writeUncertain: false, admittedAt: instantOf(new Date()) };
    const marker = { id: row.id, nonce: row.nonce };
    const file = seatGateLogPath(piSeatPaths(root, row.seat).seatRoot);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const at = row.admittedAt;
    fs.writeFileSync(file, `${JSON.stringify({ op: "seen", at, markers: [marker], via: "test" })}\n`);
    const receipts = fileRetiredTargetReceipts(new HookSeenStore(root, systemClock), root);
    expect(receipts.receiptOf(row).kind).toBe("received");
    expect(receipts.receiptOf({ ...row, gateFamily: null }).kind).toBe("received");
    fs.appendFileSync(file, `${JSON.stringify({ op: "cleared", at, markers: [marker], via: "test" })}\n`);
    expect(receipts.receiptOf(row).kind).toBe("absent");
    fs.appendFileSync(file, `${JSON.stringify({ op: "intent", at, markers: [marker], textSha: "sha", sessionFile: null, sessionOffset: 0 })}\n`);
    expect(receipts.receiptOf(row).kind).toBe("unknown");
    fs.writeFileSync(file, `${JSON.stringify({ op: "seen", at, markers: [marker], via: "test" })}\n{torn`);
    expect(receipts.receiptOf(row).kind).toBe("unknown");
    fs.writeFileSync(file, `${JSON.stringify({ op: "intent", at, markers: [{ id: "other", nonce: "0123456789abcdef" }], textSha: "sha", sessionFile: "/tmp/s.jsonl", sessionOffset: { bad: true } })}\n`);
    expect(receipts.receiptOf(row).kind).toBe("unknown");
  });
});
