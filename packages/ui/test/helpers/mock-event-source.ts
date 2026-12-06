import { vi } from "vitest";

export interface MockEventSourceInstance extends EventSource {
  listeners: Record<string, EventListenerOrEventListenerObject[]>;
  close: ReturnType<typeof vi.fn<() => void>>;
  // Test helpers
  simulateMessage(data: string): void;
  simulateError(): void;
  simulateOpen(): void;
}

export const instances: MockEventSourceInstance[] = [];

export function createMockEventSourceClass(): typeof EventSource {
  instances.length = 0;

  return class MockEventSource implements MockEventSourceInstance {
    static readonly CONNECTING = 0 as const;
    static readonly OPEN = 1 as const;
    static readonly CLOSED = 2 as const;
    readonly CONNECTING = 0 as const;
    readonly OPEN = 1 as const;
    readonly CLOSED = 2 as const;

    url: string;
    withCredentials: boolean;
    readyState = 0; // CONNECTING
    onopen: ((this: EventSource, ev: Event) => unknown) | null = null;
    onmessage: ((this: EventSource, ev: MessageEvent) => unknown) | null = null;
    onerror: ((this: EventSource, ev: Event) => unknown) | null = null;
    listeners: Record<string, EventListenerOrEventListenerObject[]> = {};
    close = vi.fn<() => void>(() => { this.readyState = 2; });

    constructor(url: string | URL, eventSourceInitDict?: EventSourceInit) {
      this.url = String(url);
      this.withCredentials = Boolean(eventSourceInitDict?.withCredentials);
      instances.push(this);

      // Auto-fire open after microtask (simulates connection)
      // But do NOT call onEvent — that's only for reconnect after error
      queueMicrotask(() => {
        this.readyState = 1; // OPEN
        this.fireEvent("open", new Event("open"));
      });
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
      const list = this.listeners[type] ?? (this.listeners[type] = []);
      list.push(listener);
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
      const list = this.listeners[type];
      if (list) {
        const idx = list.indexOf(listener);
        if (idx >= 0) list.splice(idx, 1);
      }
    }

    dispatchEvent(): boolean {
      return false;
    }

    private fireEvent(type: string, event: Event): void {
      const list = this.listeners[type];
      if (list) {
        for (const listener of [...list]) {
          if (typeof listener === "function") listener.call(this, event);
          else listener.handleEvent(event);
        }
      }
    }

    simulateMessage(data: string): void {
      const ev = new MessageEvent("message", { data });
      this.fireEvent("message", ev);
      this.onmessage?.call(this, ev);
    }

    simulateError(): void {
      this.readyState = 2; // CLOSED
      const ev = new Event("error");
      this.fireEvent("error", ev);
      this.onerror?.call(this, ev);
    }

    simulateOpen(): void {
      this.readyState = 1; // OPEN
      const ev = new Event("open");
      this.fireEvent("open", ev);
      this.onopen?.call(this, ev);
    }
  };
}
