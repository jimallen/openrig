import { describe, it, expect, vi } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { StartupController } from "../src/startup.js";
import { startupLines, type StartupSeat } from "../src/startup-lines.js";

function fixture() {
  const seat: StartupSeat = { nodeId: "n1", logicalId: "operator.agent", runtime: "codex", model: "configured-model",
    revision: "rev1", hasHistory: true, intendedAction: "awaiting-decision", freshRequired: true, tokenState: "missing",
    reason: "No native history identity was recorded", observed: { state: "stopped", detail: "No terminal", sessionName: "operator-agent@kernel" } };
  const posts: { route: string; body: Record<string, string> }[] = [];
  const gets: string[] = [];
  let response: (body: Record<string, string>) => Promise<Response> = () => Promise.resolve(new Response(JSON.stringify({ ok: true })));
  let probeState = "up";
  const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", headers: { Authorization: "Bearer test" },
    fetchImpl: (async (url, options) => {
      const route = new URL((typeof url === "string" ? url : url instanceof URL ? url.href : url.url)).pathname;
      if (options?.method === "POST") {
        const parsed: unknown = JSON.parse(typeof options.body === "string" ? options.body : "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("fixture expected an object body");
        const body: Record<string, string> = {};
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value !== "string") throw new Error("fixture expected string values");
          body[key] = value;
        }
        posts.push({ route, body }); return response(body);
      }
      gets.push(route);
      if (probeState === "down") throw new Error("connection refused");
      if (route === "/api/rigs/summary") return new Response(JSON.stringify([{ id: "r1", name: "kernel" }, { id: "bad", name: "unrelated-legacy" }]));
      return new Response(JSON.stringify({ rigId: "r1", rigName: "kernel", seats: [{ ...seat }] }));
    }),
  });
  const startDaemon = vi.fn(() => { probeState = "up";  return Promise.resolve(); });
  const onWork = vi.fn();
  const onNative = vi.fn(async () => { /* noop */ });
  const controller = new StartupController({ client, home: "/private/instance", startDaemon, onWork, onNative, onChange: () => { /* noop */ },
    probe: () => Promise.resolve(JSON.stringify(probeState === "down" ? { state: "down", discovery: { header: { lastActivityAt: null }, foundOnHost: [], whereWorkStopped: [] } } : { state: probeState })),
  });
  return { controller, seat, posts, gets, startDaemon, onWork, onNative, response: (fn: typeof response) => { response = fn; }, down: () => { probeState = "down"; } };
}
async function chooseOperator(f: ReturnType<typeof fixture>) { await f.controller.open(); await f.controller.key("enter"); }

describe("TUI startup choices", () => {
  it.each([403, 200])("shows refusal guidance without entering work when the rig list returns %s", async status => {
    const hint = "Connect this host to the private network before retrying.";
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl: () => Promise.resolve(new Response(
      JSON.stringify({ error: "outside_tailnet", what_to_do: hint }), { status },
    )) });
    const onWork = vi.fn();
    const controller = new StartupController({ client, home: "/private/instance", startDaemon: async () => { /* noop */ }, onWork,
      onChange: () => { /* noop */ }, probe: () => Promise.resolve(JSON.stringify({ state: "up" })) });
    await controller.open();
    expect(controller.state.notice).toContain(hint);
    expect(controller.state.notice).not.toContain("Daemon connected");
    expect(onWork).not.toHaveBeenCalled();
  });
  it.each([{ status: 403, guided: true }, { status: 503, guided: false }])(
    "does not run recovery probing after a required rig-list refusal ($status, guided=$guided)", async ({ status, guided }) => {
      const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl: () => Promise.resolve(Response.json(
        { error: "denied", ...(guided ? { what_to_do: "Connect first." } : {}) }, { status },
      )) });
      const probe = vi.fn(() => Promise.resolve(JSON.stringify({ state: "up" })));
      const controller = new StartupController({ client, home: "/private/instance", startDaemon: async () => { /* noop */ }, onWork: () => { /* noop */ }, onChange: () => { /* noop */ }, probe });
      await controller.open();
      expect(probe).not.toHaveBeenCalled();
    },
  );
  it("shows a launch refusal and does not reread after it", async () => {
    const f = fixture();
    await chooseOperator(f);
    const hint = "Connect this host to the private network before retrying.";
    f.response(() => Promise.resolve(new Response(JSON.stringify({ error: "outside_tailnet", what_to_do: hint }), { status: 403 })));
    const readsBefore = f.gets.length;
    await f.controller.key("enter");
    expect(f.controller.state.notice).toContain(hint);
    expect(startupLines(f.controller.state).map(line => line.text).join("\n")).toContain(hint);
    expect(f.gets).toHaveLength(readsBefore);
    expect(f.posts).toHaveLength(1);
    expect(f.onWork).not.toHaveBeenCalled();
  });
  it("does not reread a rig after its launch is explicitly refused", async () => {
    const f = fixture();
    await chooseOperator(f);
    f.response(() => Promise.resolve(new Response(JSON.stringify({ error: "outside_tailnet", what_to_do: "Connect first." }), { status: 403 })));
    const readsBefore = f.gets.length;
    await f.controller.key("enter");
    expect(f.gets).toHaveLength(readsBefore);
  });
  it("keeps fresh startup blocked after a guided 403 action", async () => {
    const f = fixture();
    await chooseOperator(f);
    f.response(() => Promise.resolve(new Response(JSON.stringify({ error: "outside_tailnet", what_to_do: "Connect first." }), { status: 403 })));
    await f.controller.key("enter");
    expect(f.controller.state.freshBlocked).toContain("Connect first.");
  });
  it("keeps a daemon's freshAllowed=false guard on a guided 200 refusal", async () => {
    const f = fixture();
    await chooseOperator(f);
    f.response(() => Promise.resolve(Response.json({ ok: false, error: "denied", what_to_do: "Connect first.", freshAllowed: false })));
    await f.controller.key("enter");
    expect(f.controller.state.freshBlocked).toContain("Connect first.");
  });
});
