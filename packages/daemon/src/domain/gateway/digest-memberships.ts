import { DispatchBuffer, type DispatchBufferFiles } from "./dispatch-buffer.js";

/** Gateway's projection of notification episodes already carried by pending digest decisions. */
export interface PendingDigestMemberships {
  pendingNotificationKeys(): readonly string[];
}

function notificationKey(value: unknown): unknown {
  return value !== null && typeof value === "object" && "notificationKey" in value ? value.notificationKey : undefined;
}

function memberReceipts(value: unknown): unknown {
  return value !== null && typeof value === "object" && "memberReceipts" in value ? value.memberReceipts : undefined;
}

/** Keep keys already seen if malformed buffer contents stop the scan, matching the existing flush behavior. */
export function makePendingDigestMemberships(home: string, files: DispatchBufferFiles): PendingDigestMemberships {
  return {
    pendingNotificationKeys(): readonly string[] {
      const keys: string[] = [];
      try {
        for (const decision of new DispatchBuffer(home, files).pending()) {
          if (!decision.decisionId.startsWith("digest:")) continue;
          const own = notificationKey(decision.payload);
          if (typeof own === "string" && own) keys.push(own);
          const members = memberReceipts(decision.payload) ?? [];
          // JSON arrays and strings are iterable. Other values stop the original scan.
          if (!Array.isArray(members) && typeof members !== "string") return keys;
          for (const member of members) {
            if (member === null || member === undefined) return keys;
            const key = notificationKey(member);
            if (typeof key === "string" && key) keys.push(key);
          }
        }
      } catch {
        // Preserve the prefix already read, just as the policy's former scan did.
      }
      return keys;
    },
  };
}
