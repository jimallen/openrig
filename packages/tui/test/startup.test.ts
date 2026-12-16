import { describe, it, expect, vi } from "vitest";
import { DaemonClient, launchNodeNotice } from "../src/daemon-client.js";
import { StartupController } from "../src/startup.js";
import { DaemonRefusalError } from "../src/refusal.js";
import { startupLines, type StartupSeat } from "../src/startup-lines.js";
import { createViewState, emptySnapshot } from "../src/state.js";
import { renderScreen } from "../src/render.js";

function fixture(baseUrl = "http://127.0.0.1:17433") {
  const seat: StartupSeat = { nodeId: "n1", logicalId: "operator.agent", runtime: "codex", model: "configured-model",
    revision: "rev1", hasHistory: true, intendedAction: "awaiting-decision", freshRequired: true, tokenState: "missing",
    reason: "No native history identity was recorded", observed: { state: "stopped", detail: "No terminal", sessionName: "operator-agent@kernel" } };
  const posts: { route: string; body: Record<string, string> }[] = [];
  let response: (body: Record<string, string>) => Promise<Response> = () => Promise.resolve(new Response(JSON.stringify({ ok: true })));
  let probeState = "up";
  const client = new DaemonClient({ baseUrl, headers: { Authorization: "Bearer test" },
    fetchImpl: ((url, options) => {
      const route = new URL(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url).pathname;
      if (options?.method === "POST") {
        const body = JSON.parse(typeof options.body === "string" ? options.body : "{}") as Record<string, string>;
        posts.push({ route, body });
        return response(body);
      }
      if (probeState === "down") return Promise.reject(new Error("connection refused"));
      if (route === "/api/rigs/summary") return Promise.resolve(new Response(JSON.stringify([{ id: "r1", name: "kernel" }, { id: "bad", name: "unrelated-legacy" }])));
      return Promise.resolve(new Response(JSON.stringify({ rigId: "r1", rigName: "kernel", seats: [{ ...seat }] })));
    }),
  });
  const startDaemon = vi.fn(() => { probeState = "up"; return Promise.resolve(); });
  const onWork = vi.fn();
  const onNative = vi.fn(() => Promise.resolve());
  const controller = new StartupController({ client, home: "/private/instance", startDaemon, onWork, onNative, onChange: () => { /* noop */ },
    probe: () => Promise.resolve(JSON.stringify(probeState === "down" ? { state: "down", discovery: { header: { lastActivityAt: null }, foundOnHost: [], whereWorkStopped: [] } } : { state: probeState })),
  });
  return { controller, client, seat, posts, startDaemon, onWork, onNative, response: (fn: typeof response) => { response = fn; }, down: () => { probeState = "down"; } };
}
async function chooseOperator(f: ReturnType<typeof fixture>) { await f.controller.open(); await f.controller.key("enter"); }

describe("TUI startup choices", () => {
  it("names a daemon URL without its userinfo on the startup screen", () => {
    const f = fixture("https://alice:synthetic-secret-e9nvl@host.invalid:7433");
    expect(f.controller.state.target).toBe("https://host.invalid:7433");
    expect(startupLines(f.controller.state).map((line) => line.text).join("\n")).not.toContain("synthetic-secret-e9nvl");
  });
  it("hides daemon URL userinfo repeated in a startup read error", async () => {
    const rawUrl = "https://alice:synthetic-secret-e9nvl@host.invalid:7433";
    const f = fixture(rawUrl);
    vi.spyOn(f.client, "rigsSummary").mockRejectedValue(new Error(`cannot reach ${rawUrl}/api/rigs/summary`));
    await f.controller.refresh();
    expect(f.controller.state.notice).not.toContain("synthetic-secret-e9nvl");
    expect(f.controller.state.detail).not.toContain("synthetic-secret-e9nvl");
  });
  it("hides URL userinfo in the top-level startup action catch", async () => {
    const raw = "https://alice:synthetic-secret-e9nvl@host.invalid:7433";
    const f = fixture(raw);
    vi.spyOn(f.client, "rigsSummary").mockRejectedValue(new DaemonRefusalError({
      method: "GET", route: "/api/rigs/summary", status: 403, error: `refused at ${raw}`, whatToDo: null,
    }));
    await f.controller.refresh();
    expect(f.controller.state.notice).not.toContain("synthetic-secret-e9nvl");
    expect(f.controller.state.notice).toContain("host.invalid:7433");
  });
  const stagedWarning = "Startup prompt still staged in worker@example; press Enter in that pane.";
  it.each([80, 140])("#736 wraps ordinary launch guidance at %s columns through layout and scroll", cols => {
    const view = createViewState({ instanceId: "test" });
    view.dispatch({ type: "tab", tab: "pulse" });
    view.dispatch({ type: "layout", contentMaxOffset: 50, contentTargetCount: 0 });
    view.dispatch({ type: "content-scroll", delta: 20 });
    view.dispatch({ type: "notice", message: launchNodeNotice("worker", { ok: true, warnings: [stagedWarning] }) });
    expect(view.get().contentOffset).toBe(0);
    for (const rows of [24, 8]) {
      let screen = renderScreen(view.get(), emptySnapshot(), { cols, rows });
      view.dispatch({ type: "layout", contentMaxOffset: screen.contentMaxOffset, contentTargetCount: screen.contentTargets.length });
      const content: Map<number, string> = new Map();
      for (let offset = 0; offset <= screen.contentMaxOffset; offset++) {
        screen = renderScreen(view.get(), emptySnapshot(), { cols, rows });
        expect(screen.lines).toHaveLength(rows);
        expect(screen.lines.every(line => !/[\r\n]/.test(line) && line.length <= cols)).toBe(true);
        screen.lines.filter(line => line.includes("┃ ")).forEach((line, index) => {
          const after = line.split("┃ ")[1];
          if (after === undefined) throw new Error(`expected separator in line: ${line}`);
          const text = after.trim();
          if (!text.startsWith("scroll ↑/↓")) content.set(offset + index, text);
        });
        view.dispatch({ type: "content-scroll", delta: 1 });
      }
      expect([...content.values()].join(" ").replace(/\s+/g, " ")).toContain(stagedWarning);
      expect(view.get().notice).toContain(stagedWarning);
      view.dispatch({ type: "content-scroll", delta: -100 });
    }
    view.dispatch({ type: "jump", section: "topology" });
    expect(view.get().notice).toBeNull();
  });
  it("#736 keeps the successful launch warning when the following read fails, without replay", async () => {
    const f = fixture(); await chooseOperator(f);
    f.response(() => { f.down(); return Promise.resolve(new Response(JSON.stringify({ ok: true, message: "Launch returned", warnings: [stagedWarning] }))); });
    await f.controller.key("enter");
    expect(f.posts).toHaveLength(1);
    expect(f.controller.state.notice).toBe(`Launch returned\n${stagedWarning}\nStatus refresh unavailable: connection refused`);
    expect(f.controller.state.busy).toBe(false);
  });
  it("opens the existing native terminal and refreshes without a launch, then explicitly continues context", async () => {
    const f = fixture(); f.seat.observed.state = "attention_required"; f.seat.contextPending = true;
    await chooseOperator(f); await f.controller.key("o");
    expect(f.onNative).toHaveBeenCalledWith(expect.objectContaining({ nodeId: "n1" }));
    expect(f.posts).toEqual([]);
    f.seat.observed.state = "running";
    await f.controller.key("c");
    expect(f.posts).toEqual([{ route: "/api/startup/r1/operator.agent", body: { action: "continue", revision: "rev1" } }]);
  });
  it("offers an explicit fresh choice for ambiguous history after positive absence", async () => {
    const f = fixture(); f.seat.intendedAction = "blocked"; f.seat.freshRequired = false; f.seat.freshAllowed = true;
    await chooseOperator(f); await f.controller.key("f");
    expect(f.controller.state.page).toBe("confirm");
    await f.controller.key("escape"); expect(f.posts).toEqual([]);
  });
  it("shows the current native gate and opens that existing seat without another launch", async () => {
    const f = fixture();
    f.seat.observed.state = "attention_required";
    f.seat.observed.detail = "Codex is waiting for hook trust approval";
    f.seat.freshAllowed = false;
    await chooseOperator(f);
    const text = startupLines(f.controller.state).map((line) => line.text).join("\n");
    expect(text).toContain("Codex is waiting for hook trust approval");
    expect(text).not.toContain("No native history identity was recorded");
    expect(text).not.toContain("Consider a fresh");
    await f.controller.key("enter");
    expect(f.posts).toEqual([]);
    expect(f.onWork).toHaveBeenCalledWith(expect.objectContaining({ rigId: "r1" }), expect.objectContaining({ nodeId: "n1" }));
  });
  it("makes terminal transport repair a separate action with no seat launch", async () => {
    const f = fixture();
    f.seat.observed.state = "transport_unavailable"; f.seat.freshAllowed = false;
    f.response(() => {
      f.seat.observed.state = "stopped"; f.seat.freshAllowed = true;
      return Promise.resolve(new Response(JSON.stringify({ ok: true })));
    });
    await chooseOperator(f);
    await f.controller.key("f"); expect(f.controller.state.page).toBe("seats");
    await f.controller.key("t");
    expect(f.posts).toEqual([{ route: "/api/startup/terminal", body: {} }]);
    await f.controller.key("f"); expect(f.controller.state.page).toBe("confirm");
    await f.controller.key("escape"); expect(f.posts).toHaveLength(1);
  });
  it("first setup starts only the daemon, then presents deliberate rig choices", async () => {
    const f = fixture(); f.down(); await f.controller.refresh();
    expect(f.controller.state.page).toBe("down");
    await f.controller.key("enter");
    expect(f.startDaemon).toHaveBeenCalledTimes(1);
    expect(f.posts).toEqual([]);
    expect(f.controller.state.page).toBe("rigs");
  });
  it("decline and refresh invalidate fresh consent with no launch effect", async () => {
    const f = fixture(); await chooseOperator(f);
    await f.controller.key("f"); expect(f.controller.state.page).toBe("confirm");
    await f.controller.key("escape"); await f.controller.key("y");
    expect(f.posts).toEqual([]);
    await f.controller.key("f"); await f.controller.key("r"); await f.controller.key("y");
    expect(f.posts).toEqual([]);
  });
  it("shows fresh confirmation and decline on an 80x24 screen even with a long instance path", async () => {
    const f = fixture(); await chooseOperator(f); await f.controller.key("f");
    f.controller.state.home = "/long-instance".repeat(20);
    const screen = renderScreen(createViewState({ instanceId: "test" }).get(), emptySnapshot(), { cols: 80, rows: 24, startup: f.controller.state });
    expect(screen.lines.join("\n")).toContain("Confirm this fresh start");
    expect(screen.lines.join("\n")).toContain("Decline; leave stopped");
  });
  it("OF-38: a refused fresh start shows the daemon's guidance, the CLI command for the saved startup files, in the notice", async () => {
    const f = fixture(); await chooseOperator(f);
    const command = `rig seat launch 'operator.agent@kernel' --fresh --startup-from stored --reason "<why>"`;
    f.response(() => Promise.resolve(new Response(JSON.stringify({ ok: false, code: "startup_source_unavailable",
      message: "This rig's spec source /specs/kernel.yaml no longer matches this seat: it no longer exists.",
      guidance: `Restore or fix the spec at that path, or start only this seat with the startup files saved at its last successful launch: ${command}.` }), { status: 409 })));
    await f.controller.key("f"); await f.controller.key("y");
    expect(f.posts).toHaveLength(1);
    expect(f.controller.state.notice).toBe(`This rig's spec source /specs/kernel.yaml no longer matches this seat: it no longer exists.\nRestore or fix the spec at that path, or start only this seat with the startup files saved at its last successful launch: ${command}.`);
  });
  it("one confirmation sends the exact seat/revision once despite repeated input", async () => {
    const f = fixture(); await chooseOperator(f);
    let finish!: (value: Response) => void;
    f.response(() => new Promise((resolve) => { finish = resolve; }));
    await f.controller.key("f");
    const first = f.controller.key("y"); await Promise.resolve();
    await f.controller.key("y"); await f.controller.key("enter");
    expect(f.posts).toEqual([{ route: "/api/startup/r1/operator.agent", body: { action: "fresh", revision: "rev1" } }]);
    f.seat.observed.state = "running";
    finish(new Response(JSON.stringify({ ok: true })));
    await first;
    expect(f.controller.state.consent).toBeUndefined();
    expect(f.controller.state.notice).toContain("new conversation");
  });
  it("reports a gate observed after a successful producer return instead of repeating its success claim", async () => {
    const f = fixture();
    f.response(() => {
      f.seat.observed = { ...f.seat.observed, state: "attention_required", detail: "Hook review needs a decision" };
      f.seat.freshAllowed = false;
      return Promise.resolve(new Response(JSON.stringify({ ok: true, message: "Previous conversation resumed." })));
    });
    await chooseOperator(f); await f.controller.key("enter");
    expect(f.controller.state.notice).toBe("Hook review needs a decision");
    expect(f.posts).toHaveLength(1);
  });
  it.each(["running", "attention_required"] as const)("#729: retains startup warnings after the %s refresh", async state => {
    const f = fixture();
    f.response(() => {
      f.seat.observed.state = state;
      f.seat.observed.detail = "Current observed state";
      return Promise.resolve(new Response(JSON.stringify({ ok: true, message: "Launch returned", warnings: ["Startup submission unverified: capture unavailable"] })));
    });
    await chooseOperator(f); await f.controller.key("enter");
    expect(f.controller.state.notice).toContain("Startup submission unverified: capture unavailable");
    if (state === "attention_required") {
      expect(f.controller.state.notice).toContain("Current observed state");
      expect(f.controller.state.notice).not.toContain("Launch returned");
    }
    expect(f.posts).toHaveLength(1);
  });
  it("a lost launch response reads the actual effect and never repeats the POST", async () => {
    const f = fixture(); f.seat.intendedAction = "resume-original";
    f.response(() => { f.seat.observed.state = "running"; f.seat.revision = "rev2"; return Promise.reject(new Error("response lost")); });
    await chooseOperator(f); await f.controller.key("enter");
    expect(f.posts).toHaveLength(1);
    await f.controller.key("enter");
    expect(f.posts).toHaveLength(1);
    expect(f.onWork).toHaveBeenCalledTimes(1);
  });
  it("#729: keeps the warning beside an independently failed startup result", async () => {
    const f = fixture();
    f.response(() => Promise.resolve(new Response(JSON.stringify({ ok: false, message: "Identity needs attention",
      warnings: ["Startup submission unverified"] }), { status: 409 })));
    await chooseOperator(f); await f.controller.key("f"); await f.controller.key("y");
    expect(f.posts).toHaveLength(1);
    expect(f.controller.state.notice).toBe("Identity needs attention\nStartup submission unverified");
    expect(f.controller.state.busy).toBe(false);
  });
  it("provider failure is visible and does not offer fresh as its cure", async () => {
    const f = fixture();
    f.response(() => {
      f.seat.freshAllowed = false;
      f.seat.prerequisite = "Codex authentication is unavailable";
      return Promise.resolve(new Response(JSON.stringify({ ok: false, code: "provider_prerequisite", freshAllowed: false, message: f.seat.prerequisite }), { status: 409 }));
    });
    await chooseOperator(f); await f.controller.key("enter"); await f.controller.key("f");
    expect(f.controller.state.page).toBe("seats");
    expect(startupLines(f.controller.state).map((line) => line.text).join("\n")).not.toContain("Consider a fresh");
    await f.controller.key("up"); await f.controller.key("r"); await f.controller.key("f");
    expect(f.controller.state.page).toBe("seats");
    expect(startupLines(f.controller.state).map((line) => line.text).join("\n")).toContain("authentication is unavailable");
    f.seat.freshAllowed = true; f.seat.prerequisite = undefined;
    await f.controller.key("r"); await f.controller.key("f");
    expect(f.controller.state.page).toBe("confirm");
  });
  it("renders the actual selected seat and a mouse action in the ordinary shell", async () => {
    const f = fixture(); await chooseOperator(f);
    const snap = emptySnapshot(); const view = createViewState({ instanceId: "test", getSnapshot: () => snap });
    const screen = renderScreen(view.get(), snap, { cols: 100, rows: 32, startup: f.controller.state });
    expect(screen.lines.join("\n")).toContain("operator.agent");
    expect(screen.lines.join("\n")).toContain("configured-model");
    expect(screen.hitMap.some((hit) => hit.action.type === "startup" && hit.action.key === "f")).toBe(true);
  });
});
