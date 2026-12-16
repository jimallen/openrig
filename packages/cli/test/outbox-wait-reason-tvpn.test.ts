import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { realDeps } from "../src/commands/daemon.js";
import { queueCommand } from "../src/commands/queue.js";
import { formatQueuedListing, type QueuedListingView } from "../src/lib/queued-listing.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(() => Promise.resolve({ state: "running", healthy: true, pid: 1, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://127.0.0.1:7433"),
  };
});

function stubClient(payload: unknown): DaemonClient {
  const fetchImpl: typeof fetch = () =>
    Promise.resolve(new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
  return new DaemonClient("http://127.0.0.1:1", { fetchImpl });
}

describe("workspaces-tvpn: CLI displays waitReason in queued listing and outbox-list", () => {
  let stdout: string[];

  beforeEach(() => {
    stdout = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      stdout.push(args.join(" "));
    });
    vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it("formatQueuedListing names why a row behind a held head waits while preserving existing pauseReason formats", () => {
    const view: QueuedListingView = {
      seat: "far:stu:exec-cos@eztrack",
      knownSeat: false,
      total: 3,
      redaction: "transcript",
      items: [
        {
          id: "seat-msg-head-0044",
          sender: "verify-ops@openrig",
          recordedAt: "2026-12-04T00:44:16.000Z",
          state: "attempting",
          attempts: 1,
          pauseReason: "far_held",
          waitReason: { kind: "paused", reason: "far_held" },
          lastRefusal: null,
          preview: "head notice",
        },
        {
          id: "seat-msg-49831965",
          sender: "verify-ops@openrig",
          recordedAt: "2026-12-04T02:36:15.000Z",
          state: "accepted",
          attempts: 0,
          pauseReason: null,
          waitReason: { kind: "behind_head", headId: "seat-msg-head-0044", headPauseReason: "far_held" },
          lastRefusal: null,
          preview: "second notice",
        },
        {
          id: "seat-msg-a61dfc1d",
          sender: "verify-ops@openrig",
          recordedAt: "2026-12-04T09:14:18.000Z",
          state: "accepted",
          attempts: 0,
          pauseReason: null,
          waitReason: { kind: "behind_head", headId: "seat-msg-head-0044", headPauseReason: null },
          lastRefusal: null,
          preview: "third notice",
        },
      ],
    };

    const lines = formatQueuedListing(view);
    const headLine = lines.find((l) => l.includes("seat-msg-head-0044"));
    const secondLine = lines.find((l) => l.includes("seat-msg-49831965"));
    const thirdLine = lines.find((l) => l.includes("seat-msg-a61dfc1d"));

    expect(headLine).toContain("paused: far_held");
    expect(headLine).not.toContain("waiting:");
    expect(secondLine).toContain("waiting: behind seat-msg-head-0044 (far_held)");
    expect(thirdLine).toContain("waiting: behind seat-msg-head-0044");
    expect(thirdLine).not.toContain("(null)");
  });

  it("rig queue outbox-list surfaces pauseReason and waitReason in both human and --json output", async () => {
    const rows = [
      {
        outboxId: "seat-msg-a61dfc1d",
        senderSession: "verify-ops@openrig",
        destinationSession: "far:stu:exec-cos@eztrack",
        deliveryState: "pending",
        messageState: "accepted",
        attempts: 0,
        waitReason: { kind: "behind_head", headId: "seat-msg-head-0044", headPauseReason: "far_held" },
      },
      {
        outboxId: "seat-msg-head-0044",
        senderSession: "verify-ops@openrig",
        destinationSession: "far:stu:exec-cos@eztrack",
        deliveryState: "pending",
        messageState: "attempting",
        attempts: 1,
        pauseReason: "far_held",
        waitReason: { kind: "paused", reason: "far_held" },
      },
    ];

    const cmd = queueCommand({
      lifecycleDeps: realDeps(),
      clientFactory: () => stubClient(rows),
    });
    cmd.exitOverride();

    await cmd.parseAsync(["node", "queue", "outbox-list", "verify-ops@openrig", "--json"]);
    const jsonOut = JSON.parse(stdout.join("\n")) as Record<string, unknown>[];
    expect(jsonOut[0]?.["waitReason"]).toEqual({
      kind: "behind_head",
      headId: "seat-msg-head-0044",
      headPauseReason: "far_held",
    });
    expect(jsonOut[1]?.["pauseReason"]).toBe("far_held");

    // Human mode (pretty JSON) also prints both pauseReason and waitReason.
    stdout.length = 0;
    await cmd.parseAsync(["node", "queue", "outbox-list", "verify-ops@openrig"]);
    const humanText = stdout.join("\n");
    expect(humanText).toContain('"kind": "behind_head"');
    expect(humanText).toContain('"headId": "seat-msg-head-0044"');
    expect(humanText).toContain('"pauseReason": "far_held"');
  });
});
