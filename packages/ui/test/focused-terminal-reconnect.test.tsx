import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, act } from "@testing-library/react";
import React from "react";

const instances: MockWS[] = [];
let autoOpen = true;

function must<T>(v: T | null | undefined, label = "value"): T {
  if (v == null) throw new Error(`expected ${label}`);
  return v;
}

class MockWS {
  url: string;
  readyState = 1;
  onopen: ((evt?: unknown) => void) | null = null;
  onclose: ((evt: { code: number; reason: string }) => void) | null = null;
  onmessage: ((evt: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closeCalled = false;

  constructor(url: string) {
    this.url = url;
    instances.push(this);
    setTimeout(() => { if (autoOpen) this.onopen?.(); }, 0);
  }
  send() { /* noop */ }
  close() { this.closeCalled = true; this.readyState = 3; }
  static OPEN = 1;
}

const terminalWrites: string[] = [];
let terminalDisposeCount = 0;

vi.stubGlobal("WebSocket", MockWS);

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    child: HTMLElement | null = null;
    open(el: HTMLElement) {
      this.child = document.createElement("div");
      this.child.className = "xterm";
      this.child.textContent = "xterm child";
      el.appendChild(this.child);
    }
    write(data: string) { terminalWrites.push(data); }
    onData() { /* noop */ }
    onResize() { /* noop */ }
    // The real xterm Terminal exposes focus() + scrollToBottom(); FocusedTerminal
    // calls both (focus on open, scrollToBottom in the scroll-to-prompt path).
    // Stub them so the component's setup does not throw in the mock.
    focus() { /* noop */ }
    scrollToBottom() { /* noop */ }
    // OPR.0.4.0.39: FocusedTerminal attaches a wheel handler for tmux scroll-back.
    attachCustomWheelEventHandler() { /* noop */ }
    dispose() {
      terminalDisposeCount++;
      this.child?.remove();
      this.child = null;
    }
    loadAddon() { /* noop */ }
    cols = 80;
    rows = 24;
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class { fit() { /* noop */ } },
}));

vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

beforeEach(() => {
  instances.length = 0;
  autoOpen = true;
  terminalWrites.length = 0;
  terminalDisposeCount = 0;
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("FocusedTerminal reconnect behavior", () => {
  // workspaces-06u5: the browser holds no token; a browser outside the daemon's tailnet is refused (403) and stops reconnecting.
  it("a browser refused as outside the tailnet stops reconnecting after the failed upgrade", async () => {
    autoOpen = false;
    const check = vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 403 }));
    const { FocusedTerminal } = await import("../src/components/terminal/FocusedTerminal.js");
    const { container } = render(React.createElement(FocusedTerminal, { sessionName: "seat" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    act(() => { must(instances[0], "instances[0]").onclose?.({ code: 1006, reason: "" }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(check).toHaveBeenCalled();
    expect(check).toHaveBeenCalledWith(expect.stringContaining("/api/terminal-auth-check"), expect.anything());
    expect(must(check.mock.calls[0], "first fetch call")[1]).not.toHaveProperty("headers");
    expect(instances).toHaveLength(1);
    expect(container.textContent).toMatch(/not on the daemon's tailnet/i);
  });
  it.each([200, 401, 404, 429, 500, 503])("auth check status %i is not a tailnet refusal and still reconnects", async (status) => {
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status }));
    const { FocusedTerminal } = await import("../src/components/terminal/FocusedTerminal.js");
    const { container } = render(React.createElement(FocusedTerminal, { sessionName: "seat" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    act(() => { must(instances[0], "instances[0]").onclose?.({ code: 1006, reason: "" }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(instances).toHaveLength(2);
    expect(container.textContent).not.toMatch(/not on the daemon's tailnet/i);
  });
  it("a failed auth check is not an auth refusal and still reconnects", async () => {
    vi.mocked(fetch).mockRejectedValue(new Error("network down"));
    const { FocusedTerminal } = await import("../src/components/terminal/FocusedTerminal.js");
    render(React.createElement(FocusedTerminal, { sessionName: "seat" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    act(() => { must(instances[0], "instances[0]").onclose?.({ code: 1006, reason: "" }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(instances).toHaveLength(2);
  });
  it("a timed-out auth check still reconnects", async () => {
    vi.mocked(fetch).mockImplementation((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => { reject(new Error("aborted")); });
    }));
    const { FocusedTerminal } = await import("../src/components/terminal/FocusedTerminal.js");
    render(React.createElement(FocusedTerminal, { sessionName: "seat" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    act(() => { must(instances[0], "instances[0]").onclose?.({ code: 1006, reason: "" }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(instances).toHaveLength(2);
  });
  it("an old session's delayed auth refusal cannot stop the replacement", async () => {
    let respond!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValue(new Promise<Response>((resolve) => { respond = resolve; }));
    const { FocusedTerminal } = await import("../src/components/terminal/FocusedTerminal.js");
    const { rerender, container } = render(React.createElement(FocusedTerminal, { sessionName: "old" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    act(() => { must(instances[0], "instances[0]").onclose?.({ code: 1006, reason: "" }); });
    rerender(React.createElement(FocusedTerminal, { sessionName: "new" }));
    await act(async () => { respond(new Response(null, { status: 403 })); await vi.advanceTimersByTimeAsync(50); });
    expect(instances).toHaveLength(2);
    expect(container.textContent).not.toMatch(/tailnet/i);
  });
  it("opens the socket with no stored token and no token in the URL (workspaces-06u5: no pairing)", async () => {
    window.localStorage.setItem("openrig.terminalBearerToken", "leftover-token");
    try {
      const { FocusedTerminal } = await import("../src/components/terminal/FocusedTerminal.js");
      const { container } = render(React.createElement(FocusedTerminal, { sessionName: "seat" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      expect(instances).toHaveLength(1);
      expect(must(instances[0], "instances[0]").url).not.toContain("token");
      expect(container.textContent).not.toMatch(/pair/i);
    } finally { window.localStorage.removeItem("openrig.terminalBearerToken"); }
  });
  it("close triggers reconnecting message + new WebSocket after 3s", async () => {
    const { FocusedTerminal } = await import("../src/components/terminal/FocusedTerminal.js");

    render(React.createElement(FocusedTerminal, { sessionName: "dev-impl@test-rig" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });

    expect(instances.length).toBe(1);
    const firstSocket = must(instances[0], "instances[0]");
    expect(firstSocket.url).toContain("/api/terminal/dev-impl%40test-rig");
    expect(firstSocket.url).not.toContain("token=");

    // Simulate session death -> onclose
    await act(() => {
      firstSocket.onclose?.({ code: 1006, reason: "connection lost" });
      return Promise.resolve();
    });

    expect(terminalWrites.some((w) => w.includes("[disconnected - reconnecting...]"))).toBe(true);

    // Advance 3s -> reconnect
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });

    expect(instances.length).toBe(2);
    const secondSocket = must(instances[1], "instances[1]");
    expect(secondSocket.url).toContain("/api/terminal/dev-impl%40test-rig");
    expect(secondSocket.url).not.toContain("token=");
  });

  it("unmount after reconnect closes the reconnected socket", async () => {
    const { FocusedTerminal } = await import("../src/components/terminal/FocusedTerminal.js");

    const { unmount } = render(React.createElement(FocusedTerminal, { sessionName: "cleanup-test" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });

    // Trigger close + reconnect
    await act(() => { must(instances[0], "instances[0]").onclose?.({ code: 1006, reason: "connection lost" });  return Promise.resolve(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });

    expect(instances.length).toBe(2);

    unmount();

    expect(must(instances[1], "instances[1]").closeCalled).toBe(true);

    // No third socket after unmount
    const countAfterUnmount = instances.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(instances.length).toBe(countAfterUnmount);
  });

  it("unmount before reconnect timer fires prevents new socket", async () => {
    const { FocusedTerminal } = await import("../src/components/terminal/FocusedTerminal.js");

    const { unmount } = render(React.createElement(FocusedTerminal, { sessionName: "early-unmount" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });

    // Trigger close to schedule reconnect
    await act(() => { must(instances[0], "instances[0]").onclose?.({ code: 1006, reason: "connection lost" });  return Promise.resolve(); });

    // Unmount before 3s
    unmount();

    // Advance past reconnect timer
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });

    // No second socket created
    expect(instances.length).toBe(1);
  });

  it("session change invalidates old socket's reconnect (no stale reconnect)", async () => {
    const { FocusedTerminal } = await import("../src/components/terminal/FocusedTerminal.js");

    const { rerender } = render(
      React.createElement(FocusedTerminal, { sessionName: "old-session" }),
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });

    expect(instances.length).toBe(1);
    const oldSocket = must(instances[0], "instances[0]");
    expect(oldSocket.url).toContain("old-session");

    // Rerender with new session (triggers cleanup + new effect)
    rerender(React.createElement(FocusedTerminal, { sessionName: "new-session" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });

    // New session socket should be created
    const newSessionSockets = instances.filter((i) => i.url.includes("new-session"));
    expect(newSessionSockets.length).toBeGreaterThanOrEqual(1);

    // Old socket's onclose fires (stale close from cleanup)
    await act(() => { oldSocket.onclose?.({ code: 1006, reason: "cleanup" });  return Promise.resolve(); });

    // Advance past reconnect timer
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });

    // No stale reconnect to old-session
    const oldSessionSockets = instances.filter((i) => i.url.includes("old-session"));
    expect(oldSessionSockets.length).toBe(1);
  });

  it("definitive close (code 1008 session not found) shows unavailable and does NOT reconnect", async () => {
    const { FocusedTerminal } = await import("../src/components/terminal/FocusedTerminal.js");

    const { container } = render(
      React.createElement(FocusedTerminal, { sessionName: "missing-session" }),
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });

    expect(instances.length).toBe(1);

    await act(() => {
      must(instances[0], "instances[0]").onclose?.({ code: 1008, reason: "session not found: missing-session" });
      return Promise.resolve();
    });

    await act(async () => { await vi.advanceTimersByTimeAsync(100); });

    expect(container.textContent).toContain("Terminal unavailable");
    expect(container.textContent).toContain("session not found");
    expect(container.querySelector(".xterm")).toBeNull();
    expect(terminalDisposeCount).toBe(1);

    const countBefore = instances.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(instances.length).toBe(countBefore);
  });

  it("transient close (code 1006) still reconnects", async () => {
    const { FocusedTerminal } = await import("../src/components/terminal/FocusedTerminal.js");

    render(React.createElement(FocusedTerminal, { sessionName: "transient-test" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });

    await act(() => {
      must(instances[0], "instances[0]").onclose?.({ code: 1006, reason: "" });
      return Promise.resolve();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });

    expect(instances.length).toBe(2);
  });
});
