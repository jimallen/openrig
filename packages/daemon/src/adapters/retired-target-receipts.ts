import fs from "node:fs";
import { storedInstantOrNull } from "../domain/sqlite-time.js";
import { SEEN_RETENTION_MS } from "../domain/seat-messaging/seen-retention.js";
import type { RetiredReceipt, RetiredTargetReceiptQuery, RetiredTargetReceipts } from "../domain/seat-messaging/retired-target-receipts.js";
import { transcriptMarkers, type HookSeenStore } from "./hook-seen-store.js";
import { codexRolloutBodies, codexRolloutMarkers } from "./codex-seat-gate.js";
import { seatMarkerKey } from "./seat-gate-marker.js";
import { piSeatPaths } from "./pi-runner-protocol.js";
import { gateLogInFlight, retiredGateLogComplete, retiredGateLogRecord, seatGateLogPath } from "./seat-gate-store.js";

/** Reads old evidence without invoking a live gate, whose lookup can mutate that evidence. */
export class FileRetiredTargetReceipts implements RetiredTargetReceipts {
  private readonly hooks: HookSeenStore;
  private readonly piRoot: string;
  private readonly now: () => number;

  constructor(hooks: HookSeenStore, piRoot: string, now: () => number = Date.now) {
    this.hooks = hooks;
    this.piRoot = piRoot;
    this.now = now;
  }

  receiptOf(row: RetiredTargetReceiptQuery): RetiredReceipt {
    if (row.multipart && row.attempted) return { kind: "unknown", cause: "multipart_not_verified" };
    if (row.nonce === null) return !row.attempted && !row.writeUncertain
      ? { kind: "absent" } : { kind: "unknown", cause: "missing_nonce" };
    const marker = { id: row.id, nonce: row.nonce };
    let unavailable = false;
    let bodyUnconfirmed = false;
    let piMissing = false;
    if (row.gateFamily !== "pi") {
      const read = this.hooks.read(row.seat, marker);
      if (read.kind === "seen") {
        if (read.record.bodySha256 !== undefined && !read.record.durable) {
          const path = read.record.transcriptPath;
          const bodies = path === null ? null : codexRolloutBodies(path);
          if (bodies === null || !bodies.has(read.record.bodySha256)) {
            bodyUnconfirmed = true;
          } else {
            return { kind: "received", family: "hook", record: { id: row.id, nonce: row.nonce, recordedAt: storedInstantOrNull(read.record.recordedAt), recordedAtText: read.record.recordedAt } };
          }
        } else {
          return { kind: "received", family: "hook", record: { id: row.id, nonce: row.nonce, recordedAt: storedInstantOrNull(read.record.recordedAt), recordedAtText: read.record.recordedAt } };
        }
      }
      unavailable ||= read.kind === "unavailable";
      if (row.attempted && read.kind === "not_seen") {
        const declared = this.hooks.readDeclaredTranscript(row.seat);
        if (declared.kind !== "declared") unavailable = true;
        else {
          try {
            const stat = fs.statSync(declared.transcriptPath);
            const claude = transcriptMarkers(declared.transcriptPath);
            const codex = codexRolloutMarkers(declared.transcriptPath);
            if (claude === null || codex === null) unavailable = true;
            else {
              const found = [claude.get(seatMarkerKey(marker)), codex.get(seatMarkerKey(marker))];
              if (found.some((value) => value !== undefined && !value.spooled)) {
                const at = stat.mtime.toISOString();
                return { kind: "received", family: "hook", record: { id: row.id, nonce: row.nonce, recordedAt: storedInstantOrNull(at), recordedAtText: at } };
              }
              if (found.some((value) => value?.spooled === true)) bodyUnconfirmed = true;
            }
          } catch { unavailable = true; }
        }
      }
    }
    if (row.gateFamily !== "hook") {
      try {
        const path = seatGateLogPath(piSeatPaths(this.piRoot, row.seat).seatRoot);
        const text = fs.readFileSync(path, "utf8");
        const complete = retiredGateLogComplete(text);
        const record = complete ? retiredGateLogRecord(text, marker) : null;
        if (record !== null) return { kind: "received", family: "pi", record: { id: row.id, nonce: row.nonce, recordedAt: storedInstantOrNull(record.at), recordedAtText: record.at } };
        unavailable ||= !complete || gateLogInFlight(text, marker);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") piMissing = true;
        else unavailable = true;
      }
    }
    if (row.gateFamily === null) return { kind: "unknown", cause: "unknown_gate_family" };
    if (bodyUnconfirmed) return { kind: "unknown", cause: "body_unconfirmed" };
    if (!row.attempted && !row.writeUncertain) return { kind: "absent" };
    if (unavailable) return { kind: "unknown", cause: "insufficient_evidence" };
    const age = row.admittedAt === null ? Number.NaN : this.now() - Date.parse(row.admittedAt);
    if (row.writeUncertain || unavailable || (row.gateFamily === "pi" && piMissing) || !Number.isFinite(age) || age < 0 || age >= SEEN_RETENTION_MS) {
      return { kind: "unknown", cause: "insufficient_evidence" };
    }
    return { kind: "absent" };
  }
}
