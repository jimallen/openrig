import type { EventBus } from "./event-bus.js";
import type { PersistedEvent } from "./rig-event-types.js";
import { storedTimeOf, type StoredTime, type TimeText } from "./time-values.js";

export interface StreamItem {
  streamItemId: string;
  tsEmitted: string;
  streamSortKey: string;
  sourceSession: string;
  body: string;
  format: string;
  hintType: string | null;
  hintUrgency: string | null;
  hintDestination: string | null;
  hintTags: string[] | null;
  interrupt: boolean;
  archivedAt: string | null;
}

export interface StreamEmitInput {
  streamItemId?: string | undefined;
  sourceSession: string;
  body: string;
  format?: string | undefined;
  hintType?: string | null;
  hintUrgency?: string | null;
  hintDestination?: string | null;
  hintTags?: string[] | null;
  interrupt?: boolean | undefined;
  /** P21 §4 era-stamp: the route passes `transport:v1` (sourceSession derived from the transport
   *  header chokepoint). Written onto the stream row; absence = claimed-era. */
  identityProvenance?: string | null;
}

export interface StreamListOptions {
  limit?: number | undefined;
  afterSortKey?: string | undefined;
  sourceSession?: string | undefined;
  hintDestination?: string | undefined;
  hintTag?: string | undefined;
  since?: TimeText | undefined;
  until?: TimeText | undefined;
  includeArchived?: boolean;
  direction?: "chronological" | "latest";
}

export interface StoredStreamItem {
  streamItemId: string;
  tsEmitted: StoredTime | { nonText: unknown };
  streamSortKey: string;
  sourceSession: string;
  body: string;
  format: string;
  hintType: string | null;
  hintUrgency: string | null;
  hintDestination: string | null;
  hintTags: string[] | null;
  interrupt: boolean;
  archivedAt: StoredTime | { nonText: unknown } | null;
}

/** Raw caller bounds stay byte-for-byte comparable even when their time is unreadable. */
export interface StreamListQuery extends Omit<StreamListOptions, "since" | "until"> {
  since?: StoredTime;
  until?: StoredTime;
}

/** Atomic stream intake and its listing questions. */
export interface StreamItems {
  emit(input: StreamEmitInput): { existing: StoredStreamItem } | { id: string; event: PersistedEvent };
  getById(id: string): StoredStreamItem | null;
  list(options?: StreamListQuery): StoredStreamItem[];
  archive(id: string): boolean;
}

function timeText(value: StoredTime | { nonText: unknown }): string {
  return "text" in value ? value.text : value.nonText as string;
}
function display(item: StoredStreamItem): StreamItem {
  return { ...item, tsEmitted: timeText(item.tsEmitted), archivedAt: item.archivedAt === null ? null : timeText(item.archivedAt) };
}

export class StreamStore {
  private readonly items: StreamItems;
  private readonly eventBus: Pick<EventBus, "notifySubscribers">;
  constructor(items: StreamItems, eventBus: Pick<EventBus, "notifySubscribers">) {
    this.items = items;
    this.eventBus = eventBus;
  }
  emit(input: StreamEmitInput): StreamItem {
    const result = this.items.emit(input);
    if ("existing" in result) return display(result.existing);
    this.eventBus.notifySubscribers(result.event);
    const emitted = this.items.getById(result.id);
    if (!emitted) {
      throw new Error(`StreamStore.emit: emitted stream item '${result.id}' not found after insert`);
    }
    return display(emitted);
  }
  getById(id: string): StreamItem | null {
    const item = this.items.getById(id);
    return item ? display(item) : null;
  }
  list(options?: StreamListOptions): StreamItem[] {
    if (!options) return this.items.list().map(display);
    const { since, until, ...rest } = options;
    return this.items.list({ ...rest, ...(since === undefined ? {} : { since: storedTimeOf(since) }),
      ...(until === undefined ? {} : { until: storedTimeOf(until) }) }).map(display);
  }
  archive(id: string): boolean { return this.items.archive(id); }
}
