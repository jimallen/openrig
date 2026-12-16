// workspaces-ldf4.5 (Option 3b): CLI --adopt flag on `rig queue claim` and `rig queue update`,
// and human/JSON rendering of HTTP 409 prior_node_qitem refusals with remedies.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueDeps } from "../src/commands/queue.js";
import { createProgram } from "../src/index.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";
import { must } from "./helpers/must.js";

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

describe("workspaces-ldf4.5 — CLI --adopt on rig queue claim / update and 409 refusal rendering", () => {
  let logs: string[];
  let errors: string[];
  let postCalls: { path: string; body: unknown }[];

  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("OPENRIG_SESSION_NAME", "build-impl@openrig");
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "0");
    logs = [];
    errors = [];
    postCalls = [];
    vi.spyOn(console, "log").mockImplementation((...args) => logs.push(args.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...args) => errors.push(args.join(" ")));
    process.exitCode = undefined;
  });

  function makeDeps(postResponse: StubResponse): QueueDeps {
    return {
      lifecycleDeps: asLifecycleDeps({}),
      clientFactory: () => asDaemonClient({
        get: vi.fn(() => Promise.resolve({ status: 200, data: {} })),
        getText: vi.fn(() => Promise.resolve({ status: 200, data: "" })),
        post: vi.fn((path: string, body: unknown) => {
          postCalls.push({ path, body });
          return Promise.resolve(postResponse);
        }),
        delete: vi.fn(() => Promise.resolve({ status: 204, data: null })),
        postText: vi.fn(() => Promise.resolve({ status: 200, data: "" })),
        postExpectText: vi.fn(() => Promise.resolve({ status: 200, data: "" })),
      }),
    };
  }

  async function run(argv: string[], postResponse: StubResponse): Promise<void> {
    const program = createProgram({ queueDeps: makeDeps(postResponse) });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "queue", ...argv]);
  }

  it("rig queue claim passes adopt: true only when --adopt is supplied", async () => {
    await run(["claim", "qitem-replaced-1", "--adopt"], {
      status: 200,
      data: { qitemId: "qitem-replaced-1", state: "in-progress" },
    });
    expect(postCalls).toEqual([{ path: "/api/queue/qitem-replaced-1/claim", body: { adopt: true } }]);

    postCalls = [];
    await run(["claim", "qitem-replaced-1"], {
      status: 200,
      data: { qitemId: "qitem-replaced-1", state: "in-progress" },
    });
    expect(postCalls).toEqual([{ path: "/api/queue/qitem-replaced-1/claim", body: {} }]);
  });

  it("rig queue update passes adopt: true when --adopt is supplied", async () => {
    await run(["update", "qitem-replaced-1", "--state", "done", "--closure-reason", "no-follow-on", "--adopt"], {
      status: 200,
      data: { qitemId: "qitem-replaced-1", state: "done" },
    });
    expect(postCalls).toHaveLength(1);
    const call = must(postCalls[0], "postCalls[0]");
    expect(call.path).toBe("/api/queue/qitem-replaced-1/update");
    expect(call.body).toMatchObject({
      state: "done",
      closureReason: "no-follow-on",
      adopt: true,
    });
  });

  it("renders HTTP 409 prior_node_qitem refusal and remedies cleanly in human mode and --json mode", async () => {
    const refusal: StubResponse = {
      status: 409,
      data: {
        error: "prior_node_qitem",
        message: "qitem qitem-replaced-1 belongs to replaced node node-old-111 for build-impl@openrig; reroute with rig queue fallback qitem-replaced-1 --destination <seat> or adopt with rig queue claim qitem-replaced-1 --adopt",
        what_to_do: "reroute with 'rig queue fallback qitem-replaced-1 --destination <seat>' or adopt with 'rig queue claim qitem-replaced-1 --adopt'",
        qitemId: "qitem-replaced-1",
        destinationSession: "build-impl@openrig",
        destinationNodeStatus: "replaced",
        priorNodeId: "node-old-111",
      },
    };

    await run(["claim", "qitem-replaced-1"], refusal);
    expect(process.exitCode).toBe(1);
    const errText = errors.join("\n");
    expect(errText).toContain("node-old-111");
    expect(errText).toContain("rig queue fallback qitem-replaced-1 --destination <seat>");
    expect(errText).toContain("rig queue claim qitem-replaced-1 --adopt");

    logs = [];
    errors = [];
    process.exitCode = undefined;
    await run(["claim", "qitem-replaced-1", "--json"], refusal);
    expect(process.exitCode).toBe(1);
    const parsed = JSON.parse(logs.join("\n")) as { ok: boolean; error: string; what_to_do: string; priorNodeId: string };
    expect(parsed).toMatchObject({
      ok: false,
      error: "prior_node_qitem",
      priorNodeId: "node-old-111",
    });
    expect(parsed.what_to_do).toContain("rig queue fallback qitem-replaced-1 --destination <seat>");
    expect(parsed.what_to_do).toContain("rig queue claim qitem-replaced-1 --adopt");
  });
});
