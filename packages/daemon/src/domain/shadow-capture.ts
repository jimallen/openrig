import type { SessionRecords } from "./session-records.js";
import type { NodeInventoryEntry } from "./node-inventory-types.js";
import type { NodeId } from "./node-id.js";
import path from "node:path";
import { CaptureObserver, type CaptureObserverStats, type ObservedBinding, type Observation } from "./capture-observer.js";

export interface ShadowConfig { destination: string; maxRecords: number; maxBytes: number; capacity: number; maxQueuedBytes: number; maxObservationBytes: number }
export interface ShadowWriter { append(bytes: string): Promise<void>; close(): Promise<void> }
export type ShadowWriterOpener = (destination: string) => Promise<ShadowWriter>;

/** What the shadow sink has reserved, completed and dropped, and whether it has stopped. */
export interface ShadowSinkStats {
  reservedRecords: number; reservedBytes: number; completedRecords: number; completedBytes: number;
  dropped: number; errors: number; stopped: boolean; error: string | null;
}

/** One reading of a shadow capture: whether it collects, its configuration, the observer and the sink. */
export interface ShadowCaptureStatus { enabled: boolean; config: ShadowConfig; observer: CaptureObserverStats; sink: ShadowSinkStats }

/** The capture hooks an inventory read takes: none when capture is off, else the observer and the seat binding of an entry. */
export type InventoryCaptureOptions =
  | { captureObserver?: undefined; observationBinding?: undefined }
  | { captureObserver: CaptureObserver; observationBinding: (entry: NodeInventoryEntry) => Omit<ObservedBinding, "sessionName" | "nodeId"> & { nodeId: NodeId } };

export class ShadowCapture {
  readonly config: ShadowConfig;
  private readonly open: ShadowWriterOpener;
  readonly observer: CaptureObserver;
  private writer: ShadowWriter | undefined;
  private written = 0;
  private bytes = 0;
  private completedRecords = 0;
  private completedBytes = 0;
  private dropped = 0;
  private sinkErrors = 0;
  private error: string | null = null;
  private stopped = false;
  private collecting = true;
  private activeDrain: Promise<number> | undefined;
  private stopping?: Promise<ReturnType<ShadowCapture["status"]>>;
  constructor(config: ShadowConfig, open: ShadowWriterOpener) {
    this.config = config;
    this.open = open;
    this.observer = new CaptureObserver(config);
  }
  async drain(): Promise<ShadowCaptureStatus> {
    if (this.activeDrain) return this.status();
    this.activeDrain = this.observer.drain(async batch => {
      for (let i = 0; i < batch.length; i++) {
        const row: Observation = batch[i]!;
        const text = JSON.stringify(row) + "\n", size = Buffer.byteLength(text);
        if (this.stopped || this.written >= this.config.maxRecords || this.bytes + size > this.config.maxBytes) {
          this.stopped = true; this.dropped++;
          continue;
        }
        try {
          this.writer ??= await this.open(this.config.destination);
          // Reserve before I/O: a partial/failed write never permits replay or budget reuse.
          this.written++; this.bytes += size;
          await this.writer.append(text);
          this.completedRecords++; this.completedBytes += size;
        } catch (error) {
          this.sinkErrors++; this.error = error instanceof Error ? error.message : "sink failed";
          this.stopped = true; this.dropped += batch.length - i;
          try { await this.writer?.close(); } catch { /* original sink error remains */ }
          this.writer = undefined;
          throw error;
        }
      }
      if (this.stopped || this.written >= this.config.maxRecords || this.bytes >= this.config.maxBytes) {
        this.stopped = true;
        try { await this.writer?.close(); }
        catch (error) { this.sinkErrors++; this.error = error instanceof Error ? error.message : "sink close failed"; }
        this.writer = undefined;
      }
    }, 64);
    try { await this.activeDrain; } finally { this.activeDrain = undefined; }
    return this.status();
  }
  /** Disable immediately, then finish the finite retained queue before closing. */
  stop(): Promise<ShadowCaptureStatus> {
    this.collecting = false;
    this.observer.stopRecording();
    return this.stopping ??= (async () => {
      await this.activeDrain;
      while (this.observer.stats().queued > 0) await this.drain();
      this.stopped = true;
      try { await this.writer?.close(); }
      catch { this.sinkErrors++; this.error = "sink close failed"; }
      this.writer = undefined;
      return this.status();
    })();
  }
  status(): ShadowCaptureStatus {
    return {enabled: this.collecting && !this.stopped, config: this.config, observer: this.observer.stats(),
      sink: {reservedRecords: this.written, reservedBytes: this.bytes, completedRecords: this.completedRecords, completedBytes: this.completedBytes, dropped: this.dropped, errors: this.sinkErrors, stopped: this.stopped, error: this.error}};
  }
}

/** Source-only opt-in. Missing/invalid configuration never creates a sink or collects bytes. */
export function configureShadowCapture(raw: string | undefined, open: ShadowWriterOpener): {capture?: ShadowCapture; error?: string} {
  if (!raw) return {};
  try {
    const c = JSON.parse(raw) as ShadowConfig;
    if (typeof c.destination !== "string" || !path.isAbsolute(c.destination) || path.normalize(c.destination) !== c.destination) throw Error("explicit absolute private destination required");
    for (const [key, max] of [["maxRecords",100000],["maxBytes",1024*1024*1024],["capacity",1000],["maxQueuedBytes",8*1024*1024],["maxObservationBytes",1024*1024]] as const) {
      if (!Number.isSafeInteger(c[key]) || c[key] < 1 || c[key] > max) throw Error(`invalid finite ${key}`);
    }
    return {capture: new ShadowCapture(Object.freeze({...c}), open)};
  } catch (error) { return {error: error instanceof Error ? error.message : "invalid shadow configuration"}; }
}

/** Inventory has its own probe path. Resolve labels synchronously before that probe awaits. */
export function inventoryCaptureOptions(records: Pick<SessionRecords, "captureBindingOf">, capture?: ShadowCapture): InventoryCaptureOptions {
  if (!capture) return {};
  return { captureObserver: capture.observer, observationBinding: (entry: NodeInventoryEntry) => {
    try {
      const binding = records.captureBindingOf(entry.nodeId, entry.canonicalSessionName);
      return {nodeId: entry.nodeId, pane: binding?.pane ?? null, occupant: binding?.occupant ?? null};
    } catch { return {nodeId: entry.nodeId, pane: null, occupant: null}; }
  }};
}
