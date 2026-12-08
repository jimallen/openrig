// workspaces-ldf4.4: CLI rendering of [prior-seat] / [removed-seat] labels in `rig queue list`,
// `Destination Node:` + `rig queue fallback` hint in `rig queue show`, and lossless `--json`.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { formatDestinationNodeBadge, type QueueDeps } from "../src/commands/queue.js";
import { createProgram } from "../src/index.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(() => Promise.resolve({ state: "running", healthy: true, pid: 1234, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433"),
  };
});

interface StubResponse {
  status: number;
  data: unknown;
}

function makeDeps(routes: Record<string, StubResponse>): QueueDeps {
  return {
    lifecycleDeps: asLifecycleDeps({}),
    clientFactory: () => asDaemonClient({
      get: vi.fn((path: string) => {
        const direct = routes[`GET ${path}`];
        if (direct) return Promise.resolve(direct);
        const prefixKey = Object.keys(routes).find((k) => k.endsWith("*") && `GET ${path}`.startsWith(k.slice(0, -1)));
        return Promise.resolve((prefixKey ? routes[prefixKey] : undefined) ?? { status: 200, data: {} });
      }),
      getText: vi.fn(() => Promise.resolve({ status: 200, data: "" })),
      post: vi.fn(() => Promise.resolve({ status: 200, data: {} })),
      delete: vi.fn(() => Promise.resolve({ status: 204, data: null })),
      postText: vi.fn(() => Promise.resolve({ status: 200, data: "" })),
      postExpectText: vi.fn(() => Promise.resolve({ status: 200, data: "" })),
    }),
  };
}

const REPLACED_ROW = {
  qitemId: "qitem-replaced-1",
  destinationSession: "worker@demo",
  sourceSession: "exec-cos@demo",
  state: "pending",
  body: "prior seat task",
  destinationNodeId: "node-old-111",
  destinationNodeStatus: "replaced",
};

const REMOVED_ROW = {
  qitemId: "qitem-removed-2",
  destinationSession: "gone@demo",
  sourceSession: "exec-cos@demo",
  state: "pending",
  body: "removed seat task",
  destinationNodeId: "node-gone-222",
  destinationNodeStatus: "removed",
};

const CURRENT_ROW = {
  qitemId: "qitem-current-3",
  destinationSession: "worker@demo",
  sourceSession: "exec-cos@demo",
  state: "pending",
  body: "live seat task",
  destinationNodeId: "node-live-333",
  destinationNodeStatus: "current",
};

const UNRECORDED_ROW = {
  qitemId: "qitem-legacy-4",
  destinationSession: "worker@demo",
  sourceSession: "exec-cos@demo",
  state: "pending",
  body: "legacy row",
  destinationNodeId: null,
  destinationNodeStatus: "unrecorded",
};

describe("workspaces-ldf4.4 — CLI [prior-seat] / [removed-seat] labels and rig queue show hints", () => {
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("OPENRIG_SESSION_NAME", "exec-cos@demo");
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "0");
    logs = [];
    errors = [];
    vi.spyOn(console, "log").mockImplementation((...args) => logs.push(args.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...args) => errors.push(args.join(" ")));
    process.exitCode = undefined;
  });

  async function run(argv: string[], routes: Record<string, StubResponse>): Promise<string> {
    const program = createProgram({ queueDeps: makeDeps(routes) });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "queue", ...argv]);
    return logs.join("\n");
  }

  it("rig queue list prints [prior-seat] for replaced and [removed-seat] for removed rows, with zero badge noise on current/unrecorded rows", async () => {
    expect(formatDestinationNodeBadge("replaced")).toBe("[prior-seat]");
    expect(formatDestinationNodeBadge("removed")).toBe("[removed-seat]");
    expect(formatDestinationNodeBadge("current")).toBeNull();
    expect(formatDestinationNodeBadge("unrecorded")).toBeNull();
    expect(formatDestinationNodeBadge("no_local_node")).toBeNull();

    const out = await run(["list"], {
      "GET /api/queue/list*": { status: 200, data: [REPLACED_ROW, REMOVED_ROW, CURRENT_ROW, UNRECORDED_ROW] },
    });
    expect(out).toContain("[prior-seat] qitem-replaced-1 -> worker@demo (node node-old-111)");
    expect(out).toContain("[removed-seat] qitem-removed-2 -> gone@demo (node node-gone-222)");
    expect(out).not.toMatch(/\[removed-seat\][^\n]*qitem-replaced-1/);
    expect(out).not.toMatch(/\[prior-seat\][^\n]*qitem-removed-2/);
    expect(out).not.toMatch(/\[(prior-seat|removed-seat)\][^\n]*qitem-current-3/);
    expect(out).not.toMatch(/\[(prior-seat|removed-seat)\][^\n]*qitem-legacy-4/);

    // Pure current + unrecorded list prints exact pretty JSON with zero extra lines:
    logs = [];
    const cleanOut = await run(["list"], {
      "GET /api/queue/list*": { status: 200, data: [CURRENT_ROW, UNRECORDED_ROW] },
    });
    expect(cleanOut).toBe(JSON.stringify([CURRENT_ROW, UNRECORDED_ROW], null, 2));
    expect(cleanOut).not.toContain("[prior-seat]");
    expect(cleanOut).not.toContain("[removed-seat]");
  });

  it("rig queue list --json preserves destinationNodeId and destinationNodeStatus as a single pure JSON document", async () => {
    const out = await run(["list", "--json"], {
      "GET /api/queue/list*": { status: 200, data: [REPLACED_ROW, REMOVED_ROW, CURRENT_ROW] },
    });
    const parsed = JSON.parse(out) as Array<{ qitemId: string; destinationNodeId: string | null; destinationNodeStatus: string }>;
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toMatchObject({ qitemId: "qitem-replaced-1", destinationNodeId: "node-old-111", destinationNodeStatus: "replaced" });
    expect(parsed[1]).toMatchObject({ qitemId: "qitem-removed-2", destinationNodeId: "node-gone-222", destinationNodeStatus: "removed" });
    expect(parsed[2]).toMatchObject({ qitemId: "qitem-current-3", destinationNodeId: "node-live-333", destinationNodeStatus: "current" });
    expect(out).not.toContain("[prior-seat]");
    expect(out).not.toContain("[removed-seat]");
  });

  it("rig queue show prints Destination Node: <id> (<status>) and actionable rig queue fallback hint on replaced and removed rows", async () => {
    const replacedOut = await run(["show", "qitem-replaced-1"], {
      "GET /api/queue/qitem-replaced-1": { status: 200, data: REPLACED_ROW },
    });
    expect(replacedOut).toContain("Destination Node: node-old-111 (replaced)");
    expect(replacedOut).toContain("rig queue fallback qitem-replaced-1 --destination <live-seat>");

    logs = [];
    const removedOut = await run(["show", "qitem-removed-2", "--full"], {
      "GET /api/queue/qitem-removed-2": { status: 200, data: REMOVED_ROW },
    });
    expect(removedOut).toContain("Destination Node: node-gone-222 (removed)");
    expect(removedOut).toContain("rig queue fallback qitem-removed-2 --destination <live-seat>");

    // Current row prints Destination Node (recorded) without a fallback hint:
    logs = [];
    const currentOut = await run(["show", "qitem-current-3"], {
      "GET /api/queue/qitem-current-3": { status: 200, data: CURRENT_ROW },
    });
    expect(currentOut).toContain("Destination Node: node-live-333 (current)");
    expect(currentOut).not.toContain("rig queue fallback");

    // Unrecorded row prints neither Destination Node nor fallback hint:
    logs = [];
    const legacyOut = await run(["show", "qitem-legacy-4"], {
      "GET /api/queue/qitem-legacy-4": { status: 200, data: UNRECORDED_ROW },
    });
    expect(legacyOut).not.toContain("Destination Node:");
    expect(legacyOut).not.toContain("rig queue fallback");
  });

  it("rig queue show --json and --full --json preserve destinationNodeId and destinationNodeStatus with valid JSON stdout", async () => {
    const previewJson = await run(["show", "qitem-replaced-1", "--json"], {
      "GET /api/queue/qitem-replaced-1": { status: 200, data: REPLACED_ROW },
    });
    const parsedPreview = JSON.parse(previewJson) as { destinationNodeId: string; destinationNodeStatus: string };
    expect(parsedPreview.destinationNodeId).toBe("node-old-111");
    expect(parsedPreview.destinationNodeStatus).toBe("replaced");

    logs = [];
    const fullJson = await run(["show", "qitem-replaced-1", "--full", "--json"], {
      "GET /api/queue/qitem-replaced-1": { status: 200, data: REPLACED_ROW },
    });
    const parsedFull = JSON.parse(fullJson) as { destinationNodeId: string; destinationNodeStatus: string };
    expect(parsedFull.destinationNodeId).toBe("node-old-111");
    expect(parsedFull.destinationNodeStatus).toBe("replaced");
  });
});
