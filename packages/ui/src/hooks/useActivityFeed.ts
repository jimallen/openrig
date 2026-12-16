import { useEffect, useState, useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  subscribeTopologyEvents,
  subscribeTopologyEventStatus,
  type TopologyEvent,
} from "../lib/topology-events.js";

export const MAX_ACTIVITY_EVENTS = 100;

/** Known feed fields remain unknown until their individual event is interpreted. */
export type ActivityPayload = Record<string, unknown> & Partial<Record<
  "qitemId" | "qitem_id" | "tags" | "source_session" | "sourceSession" | "fromSession" |
  "destination" | "destination_session" | "destinationSession" | "toSession" | "state" | "body", unknown
>>;

export interface ActivityEvent {
  seq: number;
  type: string;
  payload: ActivityPayload;
  createdAt: string;
  receivedAt: number; // Date.now() when received
}

export interface UseActivityFeedResult {
  events: ActivityEvent[];
  connected: boolean;
  feedOpen: boolean;
  setFeedOpen: (open: boolean) => void;
}

export function useActivityFeed(): UseActivityFeedResult {
  const queryClient = useQueryClient();
  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const [connected, setConnected] = useState(false);
  const [feedOpen, setFeedOpen] = useState(false);

  const addEvent = useCallback((parsed: TopologyEvent) => {
    const event: ActivityEvent = {
      seq: typeof parsed["seq"] === "number" ? parsed["seq"] : Date.now(),
      type: parsed["type"] ?? "unknown",
      payload: parsed,
      createdAt: parsed["createdAt"] ?? new Date().toISOString(),
      receivedAt: Date.now(),
    };
    setEvents((prev) => [event, ...prev].slice(0, MAX_ACTIVITY_EVENTS));

    // Invalidate package queries on package mutation events.
    if (event.type === "package.installed" || event.type === "package.rolledback") {
      void queryClient.invalidateQueries({ queryKey: ["packages"] });
    }
    // slice-04: ps + default-summary invalidations for bootstrap.completed/partial
    // are now owned (150ms-coalesced) by useGlobalEvents; ActivityFeed no longer fires them.
    if (event.type === "session.discovered" || event.type === "session.vanished") {
      void queryClient.invalidateQueries({ queryKey: ["discovery"] });
    }
    if (event.type === "mission_control.action_executed") {
      void queryClient.invalidateQueries({ queryKey: ["mission-control", "audit"] });
      void queryClient.invalidateQueries({ queryKey: ["slices"] });
      const qitemId = event.payload["qitemId"] as string | undefined;
      if (qitemId) {
        void queryClient.invalidateQueries({ queryKey: ["queue", "item", qitemId] });
      }
    }
    if (event.type === "node.claimed") {
      void queryClient.invalidateQueries({ queryKey: ["discovery"] });
      const rigId = event.payload["rigId"] as string | undefined;
      if (rigId) {
        void queryClient.invalidateQueries({ queryKey: ["rig", rigId, "graph"] });
        void queryClient.invalidateQueries({ queryKey: ["rig", rigId, "nodes"] });
        void queryClient.invalidateQueries({ queryKey: ["rig", rigId, "sessions"] });
        // slice-04: ps + default-summary now owned by useGlobalEvents (coalesced).
      }
    }

    if (event.type === "session.detached") {
      void queryClient.invalidateQueries({ queryKey: ["discovery"] });
    }

    if (
      event.type === "session.detached"
      || event.type === "node.removed"
      || event.type === "pod.deleted"
      || event.type === "rig.expanded"
      || event.type === "restore.completed"
      || event.type === "rig.deleted"
    ) {
      const rigId = event.payload["rigId"] as string | undefined;
      if (rigId) {
        void queryClient.invalidateQueries({ queryKey: ["rig", rigId, "graph"] });
        void queryClient.invalidateQueries({ queryKey: ["rig", rigId, "nodes"] });
        void queryClient.invalidateQueries({ queryKey: ["rig", rigId, "sessions"] });
      }
      // slice-04: ps + default-summary now owned (coalesced) by useGlobalEvents.
    }

    // OPR.0.3.2.20 — keep the For You attention surface live without
    // hard reload. Any queue/qitem/inbox event can change the open-
    // attention set (item created at human-gate tier, destination
    // routed to a human seat, item claimed/closed/denied, fallback
    // route added, closure overdue). Invalidate the durable query
    // so useAttentionItems refetches and the lens updates within
    // the same browser session.
    //
    // QA BLOCKING-A qitem-20260518195533: attention API returned the
    // newly-created qitem immediately, but the open Approval lens
    // did not show it until a hard reload — react-query cache
    // wasn't invalidated on queue.created.
    //
    // The string-match pattern mirrors the feed-classifier's
    // isQueueVisibilityEvent + closed-state branch. Broad-by-prefix
    // means a future new event type (e.g., `qitem.escalated`)
    // auto-invalidates without a code edit.
    if (
      event.type.startsWith("queue.")
      || event.type.startsWith("qitem.")
      || event.type.startsWith("inbox.")
    ) {
      void queryClient.invalidateQueries({ queryKey: ["attention-items"] });
      const qitemId = (event.payload["qitemId"] as string | undefined)
        ?? (event.payload["qitem_id"] as string | undefined);
      if (qitemId) {
        // Already-fetched detail (useQueueItem*); invalidate so the
        // hydrated FeedCard picks up the new state too.
        void queryClient.invalidateQueries({ queryKey: ["queue", "item", qitemId] });
      }
    }
  }, [queryClient]);

  useEffect(() => {
    const unsubscribeEvents = subscribeTopologyEvents((event) => { addEvent(event); });
    const unsubscribeStatus = subscribeTopologyEventStatus((status) => {
      setConnected(status.connected);
    });

    return () => {
      unsubscribeEvents();
      unsubscribeStatus();
    };
  }, [addEvent]);

  return { events, connected, feedOpen, setFeedOpen };
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function tailId(value: unknown, length = 6): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return value.slice(-length);
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > 0 ? normalized : null;
}

export function formatLogTime(timestamp: string | number | Date): string {
  const date = timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "??:??:??";
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/** Maps event type to a CSS color class for the status dot */
export function eventColor(type: string): string {
  if (type === "bundle.created") return "bg-accent";
  if (type.startsWith("bootstrap.")) return "bg-accent";
  if (type.startsWith("package.")) return "bg-primary";
  if (type.startsWith("rig.")) return "bg-accent";
  if (type.startsWith("snapshot.")) return "bg-primary";
  if (type.startsWith("restore.")) return "bg-warning";
  if (type === "chat.message") return "bg-primary";
  if (type === "node.startup_ready") return "bg-green-500";
  if (type === "node.startup_pending") return "bg-amber-400";
  if (type === "node.startup_failed") return "bg-destructive";
  if (type === "session.detached") return "bg-destructive";
  if (type === "session.discovered") return "bg-accent";
  if (type === "session.vanished") return "bg-destructive";
  if (type === "node.claimed") return "bg-primary";
  if (type === "node.launched") return "bg-primary";
  return "bg-foreground-muted-on-dark";
}

function fmtVal(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return value === undefined ? "undefined" : value === null ? "null" : "";
}

/** Maps event to a one-line summary string */
export function eventSummary(event: ActivityEvent): string {
  const p = event.payload;
  const rigTail = tailId(p["rigId"]);
  const snapTail = tailId(p["snapshotId"]);
  const installTail = tailId(p["installId"]);
  const nodeTail = tailId(p["nodeId"]);
  const logicalId = normalizeText(p["logicalId"]);
  const sender = normalizeText(p["sender"]);
  const body = normalizeText(p["body"]);

  switch (event.type) {
    case "bootstrap.planned":
      return `bootstrap planned ${fmtVal(p["sourceRef"])}`;
    case "bootstrap.started":
      return `bootstrap started ${fmtVal(p["sourceRef"])}`;
    case "bootstrap.completed":
      return rigTail ? `bootstrap rig#${rigTail} completed` : `bootstrap completed`;
    case "bootstrap.partial":
      return `bootstrap partial ${fmtVal(p["completed"])} ok ${fmtVal(p["failed"])} failed`;
    case "bootstrap.failed":
      return `error bootstrap ${fmtVal(p["error"])}`;
    case "package.validated":
      return `package ${fmtVal(p["packageName"])} validated`;
    case "package.planned":
      return `package ${fmtVal(p["packageName"])} planned ${fmtVal(p["actionable"])} actionable ${fmtVal(p["deferred"])} deferred`;
    case "package.installed":
      return `package ${fmtVal(p["packageName"])}@${fmtVal(p["packageVersion"])} ${fmtVal(p["applied"])} applied ${fmtVal(p["deferred"])} deferred`;
    case "package.rolledback":
      return installTail ? `rollback install#${installTail} restored ${fmtVal(p["restored"])}` : `rollback restored ${fmtVal(p["restored"])}`;
    case "package.install_failed":
      return `error package ${fmtVal(p["packageName"])} ${fmtVal(p["message"])}`;
    case "rig.created":
      return rigTail ? `rig rig#${rigTail} created` : "rig created";
    case "rig.deleted":
      return rigTail ? `rig rig#${rigTail} deleted` : "rig deleted";
    case "rig.imported":
      return rigTail ? `import ${fmtVal(p["specName"])} rig#${rigTail} created` : `import ${fmtVal(p["specName"])} created`;
    case "snapshot.created":
      return rigTail && snapTail ? `snapshot rig#${rigTail} ${fmtVal(p["kind"])} snap#${snapTail}` : `snapshot ${fmtVal(p["kind"])}`;
    case "restore.started":
      return rigTail ? `restore rig#${rigTail} started` : "restore started";
    case "restore.completed": {
      const res = p["result"];
      const nodes = Array.isArray(res)
        ? res
        : res !== null && typeof res === "object" && "nodes" in res && Array.isArray(res.nodes)
          ? res.nodes
          : [];
      return rigTail ? `restore rig#${rigTail} ${String(nodes.length)} nodes restored` : `restore ${String(nodes.length)} nodes restored`;
    }
    case "node.launched":
      return `startup ${logicalId ?? normalizeText(p["nodeId"]) ?? "unknown"} launched`;
    case "node.startup_pending":
      return nodeTail ? `startup node#${nodeTail} pending` : "startup pending";
    case "node.startup_ready":
      return nodeTail ? `startup node#${nodeTail} ready` : "startup ready";
    case "node.startup_failed":
      return nodeTail ? `error startup node#${nodeTail} ${fmtVal(p["error"])}` : `error startup ${fmtVal(p["error"])}`;
    case "session.detached":
      return `error session ${fmtVal(p["sessionName"])} lost`;
    case "bundle.created":
      return `bundle ${fmtVal(p["bundleName"])} v${fmtVal(p["bundleVersion"])} bundled`;
    case "session.discovered":
      return `discover ${fmtVal(p["tmuxSession"])}:${fmtVal(p["tmuxPane"])} ${fmtVal(p["runtimeHint"])}`;
    case "session.vanished":
      return `error ${fmtVal(p["tmuxSession"])}:${fmtVal(p["tmuxPane"])} vanished`;
    case "node.claimed":
      return rigTail ? `claim ${fmtVal(p["logicalId"])} rig#${rigTail}` : `claim ${fmtVal(p["logicalId"])}`;
    case "chat.message":
      return `chat ${sender ?? "unknown"}: ${body ?? ""}`.trim();
    default:
      return event.type;
  }
}

/** Returns a route path for navigable events, or null for non-navigable ones */
export function eventRoute(event: ActivityEvent): string | null {
  const p = event.payload;
  const rigId = p["rigId"] as string | undefined;

  // Discovery events
  if (event.type === "session.discovered" || event.type === "session.vanished") return "/discovery";
  if (event.type === "node.claimed") {
    const claimRigId = event.payload["rigId"] as string | undefined;
    return claimRigId ? `/rigs/${claimRigId}` : "/discovery";
  }

  // Bootstrap events navigate to /bootstrap
  if (event.type.startsWith("bootstrap.")) return "/bootstrap";

  // Package events remain bootstrap-adjacent in the product UX
  if (event.type.startsWith("package.")) return "/bootstrap";

  // Rig-scoped events
  if (rigId) {
    return `/rigs/${rigId}`;
  }

  return null;
}
