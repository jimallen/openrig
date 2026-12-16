// workspaces-yet9: `rig queue fallback` acts as a seat. The daemon derives the actor from the seat env (X-OpenRig-Session, stamped by
// DaemonClient) and refuses a request that names none, so the CLI checks the env first and sends nothing without it, as `rig queue update` does.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queueCommand, type QueueDeps } from "../src/commands/queue.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

vi.mock("../src/daemon-lifecycle.js", async () => ({
  ...await vi.importActual("../src/daemon-lifecycle.js"),
  getDaemonStatus: vi.fn(() => Promise.resolve(({ state: "running", healthy: true, port: 7433 }))),
  getDaemonUrl: vi.fn(() => "http://selected-daemon:7433"),
}));

function setup() {
  const posts: { path: string; body: unknown }[] = [];
  const client = {
    baseUrl: "http://selected-daemon:7433",
    get: vi.fn(() => Promise.resolve({ status: 200, data: { qitemId: "q1", state: "pending", destinationSession: "peer@rig" } })),
    post: vi.fn((path: string, body: unknown) => {
      posts.push({ path, body });
      return Promise.resolve({ status: 200, data: { qitemId: "q1", state: "pending", destinationSession: "peer@rig" } });
    }),
  };
  const deps: QueueDeps = { lifecycleDeps: asLifecycleDeps({}), clientFactory: () => asDaemonClient(client) };
  return { deps, posts };
}

let errors: string[];
beforeEach(() => {
  errors = [];
  vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
  vi.spyOn(console, "error").mockImplementation((...args) => errors.push(args.join(" ")));
  process.exitCode = undefined;
});
afterEach(() => { process.exitCode = undefined; vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("workspaces-yet9: rig queue fallback", () => {
  it("with no seat env, sends nothing and says why", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "");
    vi.stubEnv("RIGGED_SESSION_NAME", "");
    const { deps, posts } = setup();
    await queueCommand(deps).parseAsync(["node", "rig", "fallback", "q1", "--destination", "peer@rig"]);
    expect(posts).toEqual([]);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("OPENRIG_SESSION_NAME is not set");
    expect(errors.join("\n")).not.toContain("deprecated");
  });

  it("from a seat, posts the reroute once and names no actor in the body (the daemon derives it from the header)", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "seat@rig");
    const { deps, posts } = setup();
    await queueCommand(deps).parseAsync(["node", "rig", "fallback", "q1", "--destination", "peer@rig", "--reason", "down"]);
    expect(posts).toEqual([{ path: "/api/queue/q1/fallback", body: { fallbackDestination: "peer@rig", reason: "down" } }]);
  });
});
