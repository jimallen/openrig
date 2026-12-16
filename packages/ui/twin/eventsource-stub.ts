// OPR.0.4.1.11.1 (FR-3 + For-You) — EventSource stub. The static twin does not hold a live
// SSE connection, but the For-You feed + topology activity are SSE-DRIVEN (useActivityFeed /
// useGlobalEvents subscribe to /api/events), not cache-seed. So this stub: (a) for any other
// stream, is an inert no-op; (b) for /api/events, EMITS a fixed set of seeded activity events
// once, so the feed renders cards 1:1. Installed before any SSE-touching module imports.

import { feedEvents } from "./fixtures.js";

class TwinEventSource implements EventSource {
  static readonly CONNECTING = 0 as const;
  static readonly OPEN = 1 as const;
  static readonly CLOSED = 2 as const;
  readonly CONNECTING = 0 as const;
  readonly OPEN = 1 as const;
  readonly CLOSED = 2 as const;
  readyState = 0;
  url = "";
  withCredentials = false;
  onopen: ((this: EventSource, ev: Event) => unknown) | null = null;
  onmessage: ((this: EventSource, ev: MessageEvent) => unknown) | null = null;
  onerror: ((this: EventSource, ev: Event) => unknown) | null = null;

  private listeners: Map<string, Set<EventListenerOrEventListenerObject>> = new Map();
  private closed = false;

  constructor(url: string | URL, eventSourceInitDict?: EventSourceInit) {
    this.url = String(url);
    this.withCredentials = Boolean(eventSourceInitDict?.withCredentials);
    // Async (setTimeout 0) so the subscriber's addEventListener calls — which run
    // synchronously right after `new EventSource(...)` — are registered before we emit.
    if (this.url.includes("/api/events")) {
      setTimeout(() => { this.emitSeeded(); }, 0);
    }
  }

  addEventListener<K extends keyof EventSourceEventMap>(
    type: K,
    listener: (this: EventSource, ev: EventSourceEventMap[K]) => unknown,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
  ): void {
    if (!listener) return;
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener<K extends keyof EventSourceEventMap>(
    type: K,
    listener: (this: EventSource, ev: EventSourceEventMap[K]) => unknown,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
  ): void {
    if (!listener) return;
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(): boolean {
    return false;
  }

  close(): void {
    this.closed = true;
    this.readyState = TwinEventSource.CLOSED;
  }

  private fireOpen(): void {
    if (this.closed) return;
    const ev = new Event("open");
    for (const listener of this.listeners.get("open") ?? []) {
      if (typeof listener === "function") listener.call(this, ev);
      else listener.handleEvent(ev);
    }
    this.onopen?.call(this, ev);
  }

  private fireMessage(data: string): void {
    if (this.closed) return;
    const ev = new MessageEvent("message", { data });
    for (const listener of this.listeners.get("message") ?? []) {
      if (typeof listener === "function") listener.call(this, ev);
      else listener.handleEvent(ev);
    }
    this.onmessage?.call(this, ev);
  }

  private emitSeeded(): void {
    this.readyState = TwinEventSource.OPEN;
    this.fireOpen();
    for (const evt of feedEvents) {
      this.fireMessage(JSON.stringify(evt));
    }
  }
}

globalThis.EventSource = TwinEventSource;

export {};
