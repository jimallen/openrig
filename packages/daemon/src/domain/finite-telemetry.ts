import { createHash } from "node:crypto";
export type TelemetryStream = "events" | "queue-transitions" | "tenures";
export interface TelemetrySource {
    hostId: string | null;
    bootEpoch: string | null;
}
export interface TelemetryRead {
    cursor?: string | undefined;
    start?: string | undefined;
    limit?: string | undefined;
    nodeId?: string | undefined;
    rigId?: string | undefined;
    qitemId?: string | undefined;
}
export const TELEMETRY_LIMITS: { readonly rows: 128; readonly responseBytes: number; readonly recordBytes: 4096; readonly cursorBytes: 2048 } = { rows: 128, responseBytes: 128 * 1024, recordBytes: 4096, cursorBytes: 2048 } as const;
export type Row = Record<string, string | null> & {
    _id: string;
};
/** The lowest and highest retained ordinal of one history table (`high` is "0" when it is empty). */
export interface TelemetryBounds {
    low: string | null;
    high: string;
}
/**
 * What the queue-transitions stream reads: the live log and its archive, each as bounds and as a bounded page of capped columns. An adapter
 * implements it over queue_transitions / queue_transitions_archive (workspaces-pocg.9.10 Q2c-1); it runs on the connection `readTelemetryPage` was given.
 */
export interface QueueTransitionTelemetry {
    bounds(table: "active" | "archive"): TelemetryBounds;
    page(table: "active" | "archive", after: bigint, through: bigint, limit: number): Row[];
}
export interface TelemetryHistoryFacts {
    inSnapshot<T>(read: () => T): T;
    bounds(stream: "events" | "tenures", nodeId?: string): TelemetryBounds;
    eventPage(after: bigint, through: bigint, limit: number): Row[];
    tenurePage(nodeId: string, after: bigint, through: bigint, limit: number, previous: boolean): Row[];
    /** Queue-transitions reader bound to the same snapshot as this history port (omitted when unwired). */
    readonly queueTransitions?: QueueTransitionTelemetry | undefined;
}
interface Cursor {
    v: 1;
    stream: TelemetryStream;
    boot: string;
    filter: string;
    last: string;
    through: string | null;
    /** Lowest retained ordinal observed when this descending window opened. */
    floor?: string;
}
interface Gap {
    code: string;
    id?: string;
    field?: string;
    from?: string;
    through?: string;
}
const MAX_ID = 9223372036854775807n;
export class TelemetryInputError extends Error {
}
// Column names and caps are source-owned, never request SQL. The CASE prevents
// oversized legacy metadata from being materialized, not just from being sent.
export function field(column: string, alias: string, cap = 256): string {
    return `CASE WHEN typeof(${column}) = 'text' AND octet_length(${column}) <= ${String(cap)} THEN ${column} END AS ${alias},
    CASE WHEN ${column} IS NULL THEN NULL WHEN typeof(${column}) != 'text' THEN 'invalid_type'
      WHEN octet_length(${column}) > ${String(cap)} THEN 'oversized_field' END AS _gap_${alias}`;
}

function id(value: unknown): value is string {
    return typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= MAX_ID;
}
function encode(cursor: Cursor): string { return Buffer.from(JSON.stringify(cursor)).toString("base64url"); }
function decode(raw: string): Cursor {
    if (Buffer.byteLength(raw) > TELEMETRY_LIMITS.cursorBytes || !/^[A-Za-z0-9_-]+$/.test(raw))
        throw new TelemetryInputError("Invalid telemetry cursor");
    let rawValue: unknown;
    try {
        rawValue = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    }
    catch {
        throw new TelemetryInputError("Invalid telemetry cursor");
    }
    if (!rawValue || typeof rawValue !== "object")
        throw new TelemetryInputError("Invalid telemetry cursor");
    const value = rawValue as Partial<Cursor>;
    if (value.v !== 1 || !["events", "queue-transitions", "tenures"].includes(value.stream ?? "") ||
        typeof value.boot !== "string" || value.boot.length > 128 || typeof value.filter !== "string" || value.filter.length !== 64 ||
        !id(value.last) || !(value.through === null || id(value.through)))
        throw new TelemetryInputError("Invalid telemetry cursor");
    if (value.stream === "tenures" && (!id(value.floor) || value.floor === "0" || BigInt(value.floor) > BigInt(value.last)))
        throw new TelemetryInputError("Invalid tenure cursor floor");
    return value as Cursor;
}
function boundedFilter(value: string | undefined): string | null {
    if (value === undefined)
        return null;
    if (!value || Buffer.byteLength(value) > 256)
        throw new TelemetryInputError("Telemetry filter must contain 1 to 256 bytes");
    return value;
}
function utc(value: string | null): string | null {
    if (!value)
        return null;
    const explicit = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(value) ? value.replace(" ", "T") + "Z" : value;
    if (!/(Z|[+-]\d\d:\d\d)$/.test(explicit))
        return null;
    const time = Date.parse(explicit);
    return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** One finite telemetry page: its rows, where the page sits in the retained history, and how complete that history is. */
export interface TelemetryPage {
    schemaVersion: number;
    stream: TelemetryStream;
    observedAt: string;
    source: { hostId: string | null; bootEpoch: string; sequenceSpaceId: null };
    rows: Record<string, string | null>[];
    page: {
        requestedAfter: string | null; requestedBefore: string | null; lastScanned: string; through: string; retainedHighWatermark: string;
        hasMore: boolean; nextCursor: string | null; restartCursor: string | null;
        fetched: number; scanned: number; filtered: number; withheld: number; returned: number; capReason: string | null;
    };
    coverage: {
        status: string; historyCompleteness: string; retainedMinimum: string | null; gaps: Gap[]; gapCount: number; gapDetailsTruncated: boolean;
        eventPayloads: string;
    };
}

/** One read snapshot and a finite source prefix. No writes, subscription or catch-up loop. */
export function readTelemetryPage(history: TelemetryHistoryFacts, source: TelemetrySource, stream: TelemetryStream, input: TelemetryRead, observedAt: string = new Date().toISOString()): TelemetryPage {
    const nodeId = boundedFilter(input.nodeId), rigId = boundedFilter(input.rigId), qitemId = boundedFilter(input.qitemId);
    if (stream === "tenures" ? (!nodeId || rigId || qitemId) : stream === "events" ? qitemId : (nodeId || rigId))
        throw new TelemetryInputError("Unsupported filter for telemetry stream");
    if (input.cursor !== undefined && input.start !== undefined)
        throw new TelemetryInputError("Use cursor or start, not both");
    if (input.start !== undefined && !["latest", "retained"].includes(input.start))
        throw new TelemetryInputError("start must be latest or retained");
    if (stream === "tenures" && input.start !== undefined)
        throw new TelemetryInputError("Tenures start newest first; use a cursor to continue");
    const limit = input.limit === undefined ? (stream === "tenures" ? 32 : 128) : Number(input.limit);
    if ((input.limit !== undefined && !/^[0-9]+$/.test(input.limit)) || !Number.isInteger(limit) || limit < 1 || limit > TELEMETRY_LIMITS.rows)
        throw new TelemetryInputError("limit must be an integer from 1 to 128");
    const filter = createHash("sha256").update(JSON.stringify([nodeId, rigId, qitemId])).digest("hex");
    const previous = input.cursor === undefined ? null : decode(input.cursor);
    if (previous && (previous.stream !== stream || previous.filter !== filter))
        throw new TelemetryInputError("Cursor stream or filters do not match");
    if (previous?.through !== null && previous?.through !== undefined && stream !== "tenures" && BigInt(previous.last) > BigInt(previous.through))
        throw new TelemetryInputError("Cursor is past its window");
    if (previous && stream === "tenures" && (previous.last === "0" || previous.through === null || BigInt(previous.last) > BigInt(previous.through)))
        throw new TelemetryInputError("Invalid tenure cursor window");
    if (!source.bootEpoch || Buffer.byteLength(source.bootEpoch) > 128)
        throw new Error("telemetry_source_unavailable");
    const boot = source.bootEpoch;
    let readRanges: () => TelemetryBounds[];
    let readCandidates: (after: bigint, throughId: bigint, pageLimit: number, hasPrevious: boolean) => Row[];
    if (stream === "events") {
        readRanges = () => [history.bounds("events")];
        readCandidates = (after, throughId, pageLimit) => history.eventPage(after, throughId, pageLimit);
    }
    else if (stream === "tenures") {
        if (!nodeId)
            throw new TelemetryInputError("Unsupported filter for telemetry stream");
        const tenureNodeId = nodeId;
        readRanges = () => [history.bounds("tenures", tenureNodeId)];
        // An inclusive first page avoids max-int + 1 overflowing the SQLite binding.
        readCandidates = (after, throughId, pageLimit, hasPrevious) => history.tenurePage(tenureNodeId, after, throughId, pageLimit, hasPrevious);
    }
    else {
        const queue = history.queueTransitions;
        // The queue stream reads through its port bound to this snapshot at adapter composition; an unwired port refuses before any read.
        if (!queue)
            throw new Error("telemetry_queue_source_unavailable");
        readRanges = () => [queue.bounds("active"), queue.bounds("archive")];
        readCandidates = (after, throughId, pageLimit) => {
            const merged = [...queue.page("active", after, throughId, pageLimit), ...queue.page("archive", after, throughId, pageLimit)];
            merged.sort((a, b) => BigInt(a._id) < BigInt(b._id) ? -1 : BigInt(a._id) > BigInt(b._id) ? 1 : 0);
            return merged;
        };
    }
    return history.inSnapshot(() => {
        const ranges = readRanges();
        const high = ranges.reduce((a, b) => BigInt(a) > BigInt(b.high) ? a : b.high, "0");
        const lows = ranges.flatMap(r => r.low === null ? [] : [r.low]);
        const low = lows.reduce<string | null>((a, b) => a === null || BigInt(b) < BigInt(a) ? b : a, null);
        if (!id(high) || (low !== null && (!id(low) || low === "0")))
            throw new Error("telemetry_source_id_unavailable");
        const gaps: Gap[] = [];
        let gapCount = 0;
        const gap = (entry: Gap) => { gapCount++; if (gaps.length < 32)
            gaps.push(entry); };
        const startLatest = stream !== "tenures" && !previous && input.start !== "retained";
        let last = previous?.last ?? (startLatest ? high : "0");
        const requestedAfter = stream === "tenures" ? null : last;
        const through = previous?.through ?? high;
        const rows: Record<string, string | null>[] = [];
        let fetched = 0, scanned = 0, filtered = 0, withheld = 0, rowBytes = 0;
        let capReason: string | null = null;
        const floor = stream === "tenures" ? previous?.floor ?? low ?? undefined : undefined;
        const cursor = (lastId: string, end: string | null) => encode({ v: 1, stream, boot, filter, last: lastId, through: end, ...(floor ? { floor } : {}) });
        const reset = previous && (previous.boot !== boot || BigInt(previous.last) > BigInt(high) || (previous.through !== null && BigInt(previous.through) > BigInt(high)));
        if (reset)
            gap({ code: previous.boot !== boot ? "boot_boundary_history_unverified" : "watermark_regression_history_unverified" });
        if (startLatest)
            gap({ code: `historical_${stream === "events" ? "events" : "transitions"}_not_read`, through: high });
        if (stream === "tenures" && low === null)
            gap({ code: "tenure_history_unavailable" });
        if (!reset && stream === "tenures" && previous && floor && low && BigInt(low) > BigInt(floor)) {
            // Only describe the remaining part of the already observed window.
            // The cause of a changed retained floor is unknown.
            const missingThrough = (BigInt(low) < BigInt(previous.last) ? BigInt(low) : BigInt(previous.last)) - 1n;
            if (missingThrough >= BigInt(floor))
                gap({ code: "tenure_floor_history_unavailable", from: floor, through: missingThrough.toString() });
        }
        if (!reset && !startLatest && stream !== "tenures" && low && BigInt(last) + 1n < BigInt(low)) {
            const missingThrough = BigInt(low) - 1n < BigInt(through) ? (BigInt(low) - 1n).toString() : through;
            gap({ code: "before_retained_floor", from: (BigInt(last) + 1n).toString(), through: missingThrough });
            last = missingThrough;
        }
        if (!reset && !startLatest) {
            const candidates = readCandidates(BigInt(last), BigInt(through), limit, previous !== null);
            fetched = candidates.length;
            for (let i = 0; i < candidates.length && scanned < limit; i++) {
                const raw = candidates[i];
                if (!raw)
                    continue;
                let conflict = false;
                while (candidates[i + 1]?._id === raw._id) {
                    if (JSON.stringify(candidates[++i]) !== JSON.stringify(raw))
                        conflict = true;
                }
                const matches = (!nodeId || raw["nodeId"] === nodeId) && (!rigId || raw["rigId"] === rigId) && (!qitemId || raw["qitemId"] === qitemId);
                const record: Record<string, string | null> = { [stream === "events" ? "seq" : stream === "tenures" ? "generationOrdinal" : "transitionId"]: raw._id };
                for (const [key, value] of Object.entries(raw))
                    if (!key.startsWith("_"))
                        record[key] = value;
                record[stream === "tenures" ? "bootAt" : "createdAt"] = utc(raw["originalTimestamp"] ?? null);
                const size = Buffer.byteLength(JSON.stringify(record));
                // Reserve 16 KiB for the bounded envelope/cursors/gap details.
                if (matches && !conflict && size <= TELEMETRY_LIMITS.recordBytes && rowBytes + size + 1 > TELEMETRY_LIMITS.responseBytes - 16 * 1024) {
                    capReason = "response_byte_limit";
                    break;
                }
                if (stream !== "tenures" && BigInt(raw._id) > BigInt(last) + 1n)
                    gap({ code: "retained_sequence_gap", from: (BigInt(last) + 1n).toString(), through: (BigInt(raw._id) - 1n).toString() });
                if (stream === "tenures" && (previous || scanned > 0) && BigInt(raw._id) + 1n < BigInt(last))
                    gap({ code: "retained_ordinal_gap", from: (BigInt(raw._id) + 1n).toString(), through: (BigInt(last) - 1n).toString() });
                last = raw._id;
                scanned++;
                if (conflict) {
                    gap({ code: "conflicting_transition_id", id: raw._id });
                    withheld++;
                    continue;
                }
                for (const [key, value] of Object.entries(raw))
                    if (key.startsWith("_gap_") && value)
                        gap({ code: value, id: raw._id, field: key.slice(5) });
                if (raw["originalTimestamp"] !== null && !record[stream === "tenures" ? "bootAt" : "createdAt"])
                    gap({ code: "invalid_timestamp", id: raw._id });
                if (!matches) {
                    filtered++;
                    continue;
                }
                if (size > TELEMETRY_LIMITS.recordBytes) {
                    gap({ code: "record_byte_limit", id: raw._id });
                    withheld++;
                    continue;
                }
                rows.push(record);
                rowBytes += size + 1;
            }
            // A vanished tail inside an old window must not create an endless empty page.
            if (stream !== "tenures" && scanned < limit && !capReason && BigInt(last) < BigInt(through)) {
                gap({ code: "retained_sequence_gap", from: (BigInt(last) + 1n).toString(), through });
                last = through;
            }
            if (stream === "tenures" && previous && scanned === 0)
                gap({ code: "requested_tenure_window_unavailable" });
        }
        let hasMore = false;
        if (!reset && !startLatest) {
            hasMore = stream === "tenures" ? low !== null && BigInt(last) > BigInt(low) : BigInt(last) < BigInt(through);
            if (hasMore && !capReason)
                capReason = "source_row_limit";
        }
        const page = {
            requestedAfter, requestedBefore: stream === "tenures" ? previous?.last ?? null : null,
            lastScanned: last, through, retainedHighWatermark: high, hasMore,
            nextCursor: reset ? null : stream === "tenures" ? (hasMore ? cursor(last, through) : null) : cursor(last, hasMore ? through : null),
            restartCursor: reset ? (stream === "tenures" ? null : cursor(high, null)) : null,
            fetched, scanned, filtered, withheld, returned: rows.length, capReason,
        };
        const result = {
            schemaVersion: 1, stream, observedAt,
            source: { hostId: source.hostId && Buffer.byteLength(source.hostId) <= 256 ? source.hostId : null, bootEpoch: boot, sequenceSpaceId: null },
            rows, page,
            coverage: { status: reset ? "unavailable" : gapCount ? "partial" : "retained_window", historyCompleteness: "unknown", retainedMinimum: low,
                gaps, gapCount, gapDetailsTruncated: gapCount > gaps.length, eventPayloads: "not_read" },
        };
        if (Buffer.byteLength(JSON.stringify(result)) > TELEMETRY_LIMITS.responseBytes)
            throw new Error("telemetry_response_bound_exceeded");
        return result;
    });
}
