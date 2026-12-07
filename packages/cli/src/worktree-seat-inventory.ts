import { networkInterfaces } from "node:os";
import { isLoopbackAddress } from "@openrig/daemon/loopback-address";
import type { Read } from "@openrig/daemon/worktree-removal";
import { DaemonClient, localDaemonUrl } from "./client.js";
import { refusalHintLine } from "./daemon-refusal.js";

export interface WorktreeSeatInventory {
  read(): Promise<Read<{ sessions: readonly string[]; nodeIds: readonly string[] }>>;
  lastRefusal?: () => Record<string, unknown> | null;
}

export interface WorktreeSeatInventoryDeps {
  recordedUrl(): string | undefined;
  localAddresses(): readonly string[];
  request(origin: string): Promise<{ status: number; data: unknown }>;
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
        if (hint !== null && typeof response.data === "object" && response.data !== null && !Array.isArray(response.data)) {
          lastRefusalBody = response.data as Record<string, unknown>;
        }
        if (hint !== null || response.status !== 200 || typeof response.data !== "object" || response.data === null || Array.isArray(response.data)) {
          const error = `seat inventory unavailable (HTTP ${response.status})`;
          return { ok: false, error: hint === null ? error : `${error}\n${hint}` };
        }
        const data = response.data as Record<string, unknown>;
        if (!Array.isArray(data.sessions) || !data.sessions.every((x: unknown) => typeof x === "string")
          || !Array.isArray(data.nodeIds) || !data.nodeIds.every((x: unknown) => typeof x === "string")) {
          return { ok: false, error: "seat inventory response is malformed" };
        }
        return { ok: true, value: { sessions: data.sessions, nodeIds: data.nodeIds } };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

export const localWorktreeSeatInventory = worktreeSeatInventory({
  recordedUrl: localDaemonUrl,
  localAddresses: () => Object.values(networkInterfaces()).flatMap((a) => (a ?? []).map((entry) => entry.address)),
  request: (origin) => new DaemonClient(origin).get<unknown>("/api/worktree/seat-inventory"),
});
