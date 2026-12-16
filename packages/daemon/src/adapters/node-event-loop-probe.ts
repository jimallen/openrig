import { monitorEventLoopDelay, performance, type EventLoopUtilization } from "node:perf_hooks";
import {
  EVENT_LOOP_DELAY_RESOLUTION_MS,
  type EventLoopProbe,
  type LoopDelaySample,
} from "../domain/event-loop-monitor.js";

const NS_PER_MS = 1_000_000;

export interface NodeEventLoopProbeOptions {
  /** Histogram sampling resolution (ms). Defaults to {@link EVENT_LOOP_DELAY_RESOLUTION_MS}. */
  resolutionMs?: number;
}

/**
 * Node `perf_hooks` implementation of {@link EventLoopProbe} (workspaces-4irw9).
 * Wraps `monitorEventLoopDelay` (converting ns -> ms) and `performance.eventLoopUtilization`.
 */
export function createNodeEventLoopProbe(opts: NodeEventLoopProbeOptions = {}): EventLoopProbe {
  const histogram = monitorEventLoopDelay({
    resolution: opts.resolutionMs ?? EVENT_LOOP_DELAY_RESOLUTION_MS,
  });
  let eluBaseline: EventLoopUtilization = performance.eventLoopUtilization();

  return {
    start(): void {
      histogram.enable();
      eluBaseline = performance.eventLoopUtilization();
    },
    stop(): void {
      histogram.disable();
    },
    readDelay(): LoopDelaySample {
      return {
        meanMs: Number.isFinite(histogram.mean) ? histogram.mean / NS_PER_MS : 0,
        p99Ms: histogram.percentile(99) / NS_PER_MS,
      };
    },
    readUtilization(): number {
      return performance.eventLoopUtilization(eluBaseline).utilization;
    },
  };
}
