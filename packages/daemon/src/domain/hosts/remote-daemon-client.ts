// The domain's port to another OpenRig daemon speaks in named host operations and typed outcomes. HTTP paths, methods,
// headers, response codes, bounded reads and verbatim relay belong to the HTTP adapter. The caller supplies its deadline.

import type { HttpHostEntry } from "./hosts-registry-reader.js";

/** An answer or refusal from a named remote-host capability. Protocol codes are translated at the edge. */
export type RemoteHostAnswer =
  | { ok: true; payload: unknown }
  | { ok: false; kind: "timeout"; diagnostic: string }
  | { ok: false; kind: "unreachable"; reason?: "answer-too-large" | "delivery-indeterminate"; diagnostic: string }
  | { ok: false; kind: "rejected"; reason: "redirect-refused" | "permission-denied" | "not-found" | "conflict" | "bad-request" | "service-unavailable" | "remote-error" | "unexpected-response" | "message-not-found" | "seat-unresolved" | "seat-not-gated" | "target-replaced"; diagnostic: string };

/** A named reason to speak to another daemon. The adapter alone chooses paths, verbs, headers and redirect handling. */
export type RemoteHostOperation =
  | { kind: "read-attention" | "read-composed-rig" | "read-provider-status" | "read-provider-settings" | "read-far-capability"; deadlineMs: number }
  | { kind: "refresh-provider-usage"; provider: string; deadlineMs: number }
  | { kind: "launch-rig"; launch: { sourceRef: string; autoApprove?: boolean | undefined; nonInterruptive?: boolean | undefined }; deadlineMs: number }
  | { kind: "read-far-seat" | "read-far-bound-seat"; seat: string; deadlineMs: number }
  | { kind: "read-far-row"; messageId: string; deadlineMs: number }
  | { kind: "accept-far-message"; bound: boolean; message: { id: string; seat: string; text: string; messageClass: string; origin: { host: string; sender: string; label?: string }; targetNodeId?: string; urgency?: "urgent" }; deadlineMs: number }
  | { kind: "read-far-queue-item"; qitemId: string; deadlineMs: number }
  | {
      kind: "create-far-queue-item";
      item: {
        qitemId: string;
        sourceSession: string;
        destinationSession: string;
        text: string;
        priority?: string | undefined;
        tier?: string | undefined;
        tags?: readonly string[] | undefined;
        chainOfRecord?: readonly string[] | undefined;
        handedOffFrom?: string | undefined;
        targetRepo?: string | null | undefined;
        summary?: string | null | undefined;
        evidenceRef?: string | null | undefined;
        nudge?: boolean | undefined;
        steer?: boolean | undefined;
        originUnknown?: boolean | undefined;
      };
      deadlineMs: number;
    };

/** The domain port accepts named remote-host operations and typed outcomes only. */
export interface RemoteDaemonClient {
  exchange(host: HttpHostEntry, operation: RemoteHostOperation): Promise<RemoteHostAnswer>;
}
