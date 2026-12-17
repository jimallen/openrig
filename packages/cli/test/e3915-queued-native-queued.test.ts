import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { createProgram } from "../src/index.js";
import type { StatusDeps } from "../src/commands/status.js";
import { formatQueuedListing, type QueuedListingView } from "../src/lib/queued-listing.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(() => Promise.resolve({ state: "running", healthy: true, pid: 1, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433"),
  };
});

describe("workspaces-e3915 D2: rig seat queued displays native_queued state and age", () => {
  let out: string[];

  beforeEach(() => {
    out = [];
    vi.spyOn(console, "log").mockImplementation((...a) => { out.push(a.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...a) => { out.push(a.join(" ")); });
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it("names native_queued with its age on the head row and behind_head (native_queued) on trailing rows", () => {
    const nowMs = Date.parse("2026-12-16T22:30:05.822Z");
    const view: QueuedListingView = {
      seat: "build-impl2@openrig",
      knownSeat: true,
      total: 2,
      redaction: "transcript",
      items: [
        {
          id: "5e78f0ca-59c5-42c1-801e-1496d53a1fd8",
          sender: "exec-cos@openrig",
          recordedAt: "2026-12-16T18:14:05.822Z",
          state: "attempting",
          attempts: 1,
          pauseReason: "native_queued",
          waitReason: { kind: "paused", reason: "native_queued" },
          lastRefusal: null,
          ageMs: (4 * 60 + 16) * 60_000,
          preview: "exec-cos -> build-impl2: routine head",
        },
        {
          id: "trailing-0002",
          sender: "exec-cos@openrig",
          recordedAt: "2026-12-16T18:22:15.000Z",
          state: "accepted",
          attempts: 0,
          pauseReason: null,
          waitReason: { kind: "behind_head", headId: "5e78f0ca-59c5-42c1-801e-1496d53a1fd8", headPauseReason: "native_queued" },
          lastRefusal: null,
          preview: "exec-cos -> build-impl2: trailing",
        },
      ],
    };

    const lines = formatQueuedListing(view, nowMs);
    const headLine = lines.find((l) => l.includes("5e78f0ca-59c5-42c1-801e-1496d53a1fd8"));
    const trailingLine = lines.find((l) => l.includes("trailing-0002"));

    expect(headLine).toContain("native_queued");
    expect(headLine).toContain("4h16m");
    expect(trailingLine).toContain("waiting: behind 5e78f0ca-59c5-42c1-801e-1496d53a1fd8 (native_queued)");
  });

  it("derives native_queued age from recordedAt when ageMs is absent and formats sub-minute waits as <1m", () => {
    const nowMs = Date.parse("2026-12-16T22:30:30.000Z");
    const view: QueuedListingView = {
      seat: "build-impl2@openrig",
      knownSeat: true,
      total: 1,
      redaction: "transcript",
      items: [
        {
          id: "fresh-native-queued",
          sender: "exec-cos@openrig",
          recordedAt: "2026-12-16T22:30:05.000Z",
          state: "attempting",
          attempts: 1,
          pauseReason: "native_queued",
          waitReason: { kind: "paused", reason: "native_queued" },
          lastRefusal: null,
          preview: "fresh routine head",
        },
      ],
    };

    const lines = formatQueuedListing(view, nowMs);
    const headLine = lines.find((l) => l.includes("fresh-native-queued"));
    expect(headLine).toContain("paused: native_queued (held in seat's native queue, <1m)");
  });

  it("end-to-end rig seat queued preserves daemon ageMs through parseQueuedListingView", async () => {
    const deps: StatusDeps = {
      lifecycleDeps: {} as StatusDeps["lifecycleDeps"],
      clientFactory: () => asDaemonClient({
        get: vi.fn(() => Promise.resolve({
          status: 200,
          data: {
            seat: "build-impl2@openrig",
            knownSeat: true,
            total: 1,
            redaction: "transcript",
            items: [
              {
                id: "5e78f0ca-59c5-42c1-801e-1496d53a1fd8",
                sender: "exec-cos@openrig",
                recordedAt: "2031-03-04T09:00:00.000Z",
                state: "attempting",
                attempts: 1,
                lane: 2,
                pauseReason: "native_queued",
                waitReason: { kind: "paused", reason: "native_queued" },
                lastRefusal: null,
                nextAttemptAt: null,
                previousOccupant: null,
                ageMs: (4 * 60 + 16) * 60_000,
                preview: "routine head",
                bodyBytes: 12,
              },
            ],
          },
        })),
      }),
    };
    const program = createProgram({ queueDeps: deps, workflowDeps: deps, watchdogDeps: deps, seatDeps: deps, sendDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "seat", "queued", "build-impl2@openrig"]);
    expect(out.join("\n")).toContain("paused: native_queued (held in seat's native queue, 4h16m)");
  });
});
