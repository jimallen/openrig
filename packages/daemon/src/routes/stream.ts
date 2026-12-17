import { jsonBody } from "./json-body.js";
import type { Hono, Context } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import { streamSSE } from "hono/streaming";
import type { EventBus } from "../domain/event-bus.js";
import type { StreamStore } from "../domain/stream-store.js";
import { requireSenderIdentity, resolveRecordedProvenance } from "./require-sender-identity.js";
import { queryLimit } from "./query-limit.js";
import { timeTextOf, type TimeText } from "../domain/time-values.js";

const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function hasSubMillisecondPrecision(value: string): boolean {
  const fraction = /\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/.exec(value)?.[1];
  return /[1-9]/.test(fraction?.slice(3) ?? "");
}

function normalizeIsoTimestamp(value: string): string | null {
  const match = ISO_TIMESTAMP.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const local = new Date(0);
  local.setUTCFullYear(year, month - 1, day);
  local.setUTCHours(hour, minute, second, 0);
  if (
    local.getUTCFullYear() !== year ||
    local.getUTCMonth() + 1 !== month ||
    local.getUTCDate() !== day ||
    local.getUTCHours() !== hour ||
    local.getUTCMinutes() !== minute ||
    local.getUTCSeconds() !== second
  ) return null;
  const epochMs = Date.parse(value);
  return Number.isFinite(epochMs) ? new Date(epochMs).toISOString() : null;
}

/**
 * Coordination L1 — Stream HTTP routes (PL-004 Phase A).
 *
 * Host-scoped (no rigId in path). Append-only intake/audit root for the
 * coordination primitive. CLI `rig stream` calls these endpoints.
 */
export function streamRoutes(): Hono {
  const app = createRouteApp();

  function getStore(c: Context): StreamStore {
    const store = c.get("streamStore");
    if (!store) throw new Error("streamStore is not wired into this app");
    return store;
  }

  function getEventBus(c: Context): EventBus {
    return c.get("eventBus");
  }

  // POST /emit — append a stream item
  app.post("/emit", async (c) => {
    const body = await jsonBody<{
      streamItemId?: string;
      sourceSession?: string;
      body?: string;
      format?: string;
      hintType?: string | null;
      hintUrgency?: string | null;
      hintDestination?: string | null;
      hintTags?: string[] | null;
      interrupt?: boolean;
    }>(c);

    // P21 I3: the stream source is the transport-derived identity, never body.sourceSession.
    const identity = requireSenderIdentity(c, { verb: "stream emit", bodyClaim: body.sourceSession });
    if (!identity.ok) return identity.response;
    if (!body.body) return c.json({ error: "body is required" }, 400);

    const store = getStore(c);
    const item = store.emit({
      streamItemId: body.streamItemId,
      sourceSession: identity.session,
      body: body.body,
      format: body.format,
      hintType: body.hintType ?? null,
      hintUrgency: body.hintUrgency ?? null,
      hintDestination: body.hintDestination ?? null,
      hintTags: body.hintTags ?? null,
      interrupt: body.interrupt,
      identityProvenance: resolveRecordedProvenance(c, identity), // P21 §4 era-stamp: transport:v1 if the header proved it here, else claimed:v1 (resolveRecordedProvenance degrades)
    });
    return c.json(item, 201);
  });

  // GET /list — paginated list with filters
  app.get("/list", (c) => {
    const parsed = queryLimit(c);
    if (!parsed.ok) return parsed.response;
    const limit = parsed.limit;
    const nonEmpty = (v: string | undefined): string | undefined => (v !== undefined && v.length > 0 ? v : undefined);
    const afterSortKey = nonEmpty(c.req.query("afterSortKey"));
    const direction = c.req.query("direction");
    if (direction && direction !== "chronological" && direction !== "latest") {
      return c.json({ error: "direction must be chronological or latest" }, 400);
    }
    if (direction === "latest" && afterSortKey) {
      return c.json({ error: "direction=latest cannot be combined with afterSortKey" }, 400);
    }
    const parsedDirection = direction === "latest" || direction === "chronological" ? direction : undefined;
    const sourceSession = nonEmpty(c.req.query("sourceSession"));
    const hintDestination = nonEmpty(c.req.query("hintDestination"));
    const hintTag = nonEmpty(c.req.query("hintTag"));
    const sinceInput = nonEmpty(c.req.query("since"));
    const untilInput = nonEmpty(c.req.query("until"));
    let since: TimeText | undefined;
    let until: TimeText | undefined;
    if (sinceInput) {
      if (hasSubMillisecondPrecision(sinceInput)) {
        return c.json({ error: "since must use at most millisecond precision" }, 400);
      }
      const normalized = normalizeIsoTimestamp(sinceInput);
      if (!normalized) return c.json({ error: "since must be a valid ISO timestamp" }, 400);
      since = timeTextOf(normalized);
    }
    if (untilInput) {
      if (hasSubMillisecondPrecision(untilInput)) {
        return c.json({ error: "until must use at most millisecond precision" }, 400);
      }
      const normalized = normalizeIsoTimestamp(untilInput);
      if (!normalized) return c.json({ error: "until must be a valid ISO timestamp" }, 400);
      until = timeTextOf(normalized);
    }
    if (since && until && since > until) {
      return c.json({ error: "since must not be after until" }, 400);
    }
    const includeArchived = c.req.query("includeArchived") === "true";

    const store = getStore(c);
    const items = store.list({
      limit,
      afterSortKey,
      sourceSession,
      hintDestination,
      hintTag,
      since,
      until,
      includeArchived,
      ...(parsedDirection ? { direction: parsedDirection } : {}),
    });
    return c.json(items);
  });

  // GET /watch — SSE for new stream.emitted events.
  // MUST precede /:streamItemId so the literal `watch` and `sse` paths
  // win over the bare-param route (otherwise GET /api/stream/sse resolves
  // as /:streamItemId with id="sse" and returns 404 stream-item-not-found).
  // Mounted at both /watch (legacy alias) and /sse (Phase A contract per
  // IMPL § Routes: GET /api/stream/sse). Same handler; either path emits
  // the identical event stream.
  const sseHandler = (c: Parameters<typeof streamSSE>[0]) => {
    const eventBus = getEventBus(c);
    const store = getStore(c);

    return streamSSE(c, async (stream) => {
      const initialDone = { value: false };
      const pending: { id: string; data: string }[] = [];

      const unsubscribe = eventBus.subscribe((event) => {
        if (event.type !== "stream.emitted") return;
        const item = store.getById(event.streamItemId);
        if (!item) return;
        const sse = { id: item.streamItemId, data: JSON.stringify(item) };
        if (initialDone.value) {
          const ignoreSseWriteError = (): void => undefined;
          stream.writeSSE(sse).catch(ignoreSseWriteError);
        } else {
          pending.push(sse);
        }
      });

      const aborted: Promise<void> = new Promise((resolve) => {
        stream.onAbort(() => { resolve(); });
      });

      try {
        const initial = store.list({ limit: 50 });
        const sentIds: Set<string> = new Set();
        for (const item of initial) {
          await stream.writeSSE({ id: item.streamItemId, data: JSON.stringify(item) });
          sentIds.add(item.streamItemId);
        }

        initialDone.value = true;
        for (const p of pending) {
          if (!sentIds.has(p.id)) await stream.writeSSE(p);
        }

        await aborted;
      } finally {
        unsubscribe();
      }
    });
  };

  app.get("/watch", sseHandler);
  app.get("/sse", sseHandler);

  // GET /:streamItemId — fetch one
  app.get("/:streamItemId", (c) => {
    const id = c.req.param("streamItemId");
    const store = getStore(c);
    const item = store.getById(id);
    if (!item) return c.json({ error: "stream item not found" }, 404);
    return c.json(item);
  });

  // POST /:streamItemId/archive
  app.post("/:streamItemId/archive", (c) => {
    const id = c.req.param("streamItemId");
    const store = getStore(c);
    const ok = store.archive(id);
    if (!ok) return c.json({ error: "stream item not found or already archived" }, 404);
    return c.json({ ok: true });
  });

  return app;
}
