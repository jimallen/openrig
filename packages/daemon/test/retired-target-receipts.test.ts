import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileRetiredTargetReceipts } from "../src/adapters/retired-target-receipts.js";
import { HookSeenStore, seatGateFolder } from "../src/adapters/hook-seen-store.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { instantOf, parseInstant } from "../src/domain/time-values.js";
import { piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { seatGateLogPath } from "../src/adapters/seat-gate-store.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe("retired target receipt evidence", () => {
  it("preserves a matching receipt after the target is gone", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "retired-receipt-")); roots.push(root);
    const store = new HookSeenStore(root);
    const row = { id: messageId("message-1"), seat: "dev-test@rig", nonce: "nonce", gateFamily: "hook" as const,
      attempted: true, writeUncertain: false, admittedAt: instantOf(new Date()) };
    store.markReceived(row.seat, { id: row.id, nonce: row.nonce });
    const receipts = new FileRetiredTargetReceipts(store, root);
    expect(receipts.receiptOf(row).kind).toBe("received");
    expect(receipts.receiptOf({ ...row, nonce: "wrong" }).kind).toBe("absent");
  });

  it("keeps missing, uncertain and expired evidence distinct from absence", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "retired-receipt-")); roots.push(root);
    const receipts = new FileRetiredTargetReceipts(new HookSeenStore(root), root, () => Date.parse("2026-12-12T00:00:00Z"));
    const row = { id: messageId("message-1"), seat: "dev-test@rig", nonce: "nonce", gateFamily: "hook" as const,
      attempted: true, writeUncertain: false, admittedAt: parseInstant("2026-12-11T00:00:00.000Z") };
    expect(receipts.receiptOf(row).kind).toBe("absent");
    expect(receipts.receiptOf({ ...row, gateFamily: null }).kind).toBe("unknown");
    expect(receipts.receiptOf({ ...row, gateFamily: "pi" }).kind).toBe("unknown");
    expect(receipts.receiptOf({ ...row, writeUncertain: true }).kind).toBe("unknown");
    expect(receipts.receiptOf({ ...row, admittedAt: parseInstant("2026-11-01T00:00:00.000Z") }).kind).toBe("unknown");
    expect(receipts.receiptOf({ ...row, admittedAt: null }).kind).toBe("unknown");
    expect(receipts.receiptOf({ ...row, gateFamily: "pi", attempted: false }).kind).toBe("absent");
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
    expect(new FileRetiredTargetReceipts(new HookSeenStore(root), root).receiptOf(row).kind).toBe("unknown");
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
    const receipts = new FileRetiredTargetReceipts(new HookSeenStore(root), root);
    expect(receipts.receiptOf(row).kind).toBe("received");
    expect(receipts.receiptOf({ ...row, gateFamily: null }).kind).toBe("received");
    fs.appendFileSync(file, `${JSON.stringify({ op: "cleared", at, markers: [marker], via: "test" })}\n`);
    expect(receipts.receiptOf(row).kind).toBe("absent");
    fs.appendFileSync(file, `${JSON.stringify({ op: "intent", at, markers: [marker], textSha: "sha", sessionFile: null, sessionOffset: 0 })}\n`);
    expect(receipts.receiptOf(row).kind).toBe("unknown");
    fs.writeFileSync(file, `${JSON.stringify({ op: "seen", at, markers: [marker], via: "test" })}\n{torn`);
    expect(receipts.receiptOf(row).kind).toBe("unknown");
  });
});
