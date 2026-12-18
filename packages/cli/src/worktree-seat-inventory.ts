import { networkInterfaces } from "node:os";
import { isLoopbackAddress } from "@openrig/daemon/loopback-address";
import type { DaemonSeatInventorySnapshot, Read } from "@openrig/daemon/worktree-removal";
import { DaemonClient, localDaemonUrl } from "./client.js";
import { asPlainRecord, refusalHintLine } from "./daemon-refusal.js";

export interface WorktreeSeatInventory {
  read(): Promise<Read<DaemonSeatInventorySnapshot>>;
  lastRefusal?: () => Record<string, unknown> | null;
}

export interface WorktreeSeatInventoryDeps {
  recordedUrl(): string | undefined;
  localAddresses(): readonly string[];
  request(origin: string): Promise<{ status: number; data: unknown }>;
}

function parseCallerField(raw: unknown): { ok: true; value: DaemonSeatInventorySnapshot["caller"] } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  const rec = asPlainRecord(raw);
  if (rec === null || typeof rec["verified"] !== "boolean") return { ok: false };
  if (rec["verified"]) {
    if (typeof rec["session"] !== "string" || typeof rec["nodeId"] !== "string") return { ok: false };
    return { ok: true, value: { verified: true, session: rec["session"], nodeId: rec["nodeId"] } };
  }
  if (typeof rec["reason"] !== "string") return { ok: false };
  return { ok: true, value: { verified: false, reason: rec["reason"] } };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((x: unknown) => typeof x === "string");
}

/** Read only this home's recorded local daemon; an unavailable or unrecognised answer proves nothing. */
export function worktreeSeatInventory(deps: WorktreeSeatInventoryDeps): WorktreeSeatInventory {
  let lastRefusalBody: Record<string, unknown> | null = null;
  return {
    lastRefusal: () => lastRefusalBody,
    async read() {
      lastRefusalBody = null;
      try {
        const recorded = deps.recordedUrl();
        if (!recorded) return { ok: false, error: "no local daemon address is recorded" };
        const url = new URL(recorded);
        const host = url.hostname.replace(/^\[|\]$/g, "");
        if (host === "0.0.0.0" || host === "::") url.hostname = "127.0.0.1";
        else if (!isLoopbackAddress(host) && !deps.localAddresses().includes(host)) {
          return { ok: false, error: "recorded daemon address is not local" };
        }
        const response = await deps.request(url.origin);
        const hint = refusalHintLine(response.data);
        const dataRecord = asPlainRecord(response.data);
        if (hint !== null && dataRecord !== null) {
          lastRefusalBody = dataRecord;
        }
        if (hint !== null || response.status !== 200 || dataRecord === null) {
          const error = `seat inventory unavailable (HTTP ${String(response.status)})`;
          return { ok: false, error: hint === null ? error : `${error}\n${hint}` };
        }
        if (!Array.isArray(dataRecord["sessions"]) || !dataRecord["sessions"].every((x: unknown) => typeof x === "string")
          || !Array.isArray(dataRecord["nodeIds"]) || !dataRecord["nodeIds"].every((x: unknown) => typeof x === "string")) {
          return { ok: false, error: "seat inventory response is malformed" };
        }
        // workspaces-cbpmh: optional (an older daemon sends none, and every name then answers); when sent it must be a string array.
        const active: unknown = dataRecord["activeRigSessions"];
        if (active !== undefined && !isStringArray(active)) {
          return { ok: false, error: "seat inventory response is malformed" };
        }
        const parsedCaller = parseCallerField(dataRecord["caller"]);
        if (!parsedCaller.ok) {
          return { ok: false, error: "seat inventory response is malformed" };
        }
        return {
          ok: true,
          value: {
            sessions: dataRecord["sessions"],
            nodeIds: dataRecord["nodeIds"],
            ...(isStringArray(active) ? { activeRigSessions: active } : {}),
            ...(parsedCaller.value !== undefined ? { caller: parsedCaller.value } : {}),
          },
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

export const localWorktreeSeatInventory: WorktreeSeatInventory = worktreeSeatInventory({
  recordedUrl: localDaemonUrl,
  localAddresses: () => Object.values(networkInterfaces()).flatMap((a) => (a ?? []).map((entry) => entry.address)),
  request: (origin) => new DaemonClient(origin).get("/api/worktree/seat-inventory"),
});
