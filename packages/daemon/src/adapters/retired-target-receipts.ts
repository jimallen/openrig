import fs from "node:fs";
import { storedInstantOrNull } from "../domain/sqlite-time.js";
import type { RetiredEvidence, RetiredEvidenceReader, RetiredTargetReceiptQuery } from "../domain/seat-messaging/retired-target-receipts.js";
import { transcriptMarkers, type HookSeenStore } from "./hook-seen-store.js";
import { codexRolloutBodies, codexRolloutMarkers } from "./codex-seat-gate.js";
import { seatMarkerKey } from "./seat-gate-marker.js";
import { piSeatPaths } from "./pi-runner-protocol.js";
import { gateLogInFlight, retiredGateLogComplete, retiredGateLogRecord, seatGateLogPath } from "./seat-gate-store.js";

/** Reads a retired target's hook, transcript and Pi gate evidence without invoking a live gate, whose lookup can mutate it.
 *  It reports what it found; RetiredReceiptJudge decides what that proves. */
export class FileRetiredEvidence implements RetiredEvidenceReader {
  private readonly hooks: HookSeenStore;
  private readonly piRoot: string;

  constructor(hooks: HookSeenStore, piRoot: string) {
    this.hooks = hooks;
    this.piRoot = piRoot;
  }

  evidenceOf(row: RetiredTargetReceiptQuery & { readonly nonce: string }): RetiredEvidence {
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
    return { kind: "not_found", unavailable, bodyUnconfirmed, piLogMissing: piMissing };
  }
}
