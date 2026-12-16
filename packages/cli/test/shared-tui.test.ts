import { describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { attachSharedTui, resolveSharedTerminal, sharedTuiTarget } from "../src/shared-tui.js";
import { tuiCommand } from "../src/commands/tui.js";
import { probeFrontDoor } from "../src/front-door.js";
import { must } from "./helpers/must.js";

function client(rigs: unknown, nodes: unknown, status = 200) {
  return { get: vi.fn((path: string): Promise<{ status: number; data: unknown }> => Promise.resolve({ status, data: path === "/api/ps" ? rigs : nodes })) };
}
/** sharedTuiTarget over the spy. The client's `get<T>` is generic and a vi.fn spy is not, so the spy's reply is read as the caller's T here, once. */
function target(c: { baseUrl?: string; get: ReturnType<typeof client>["get"] }): Promise<string> {
  return sharedTuiTarget({
    ...(c.baseUrl === undefined ? {} : { baseUrl: c.baseUrl }),
    get: <T>(path: string) => c.get(path) as Promise<{ status: number; data: T }>,
  });
}
const kernel = [{ rigId: "selected-instance-kernel", rigName: "kernel" }];
const terminal = { podId: "database-pod-id", logicalId: "operator.human", runtime: "terminal", canonicalSessionName: "actual-terminal", tmuxAttachCommand: "hc attach -- actual-terminal" };

describe("shared kernel TUI", () => {
  it.each(["rigs", "nodes"])("shared TUI keeps the %s refusal guidance", async (failed) => {
    const body = { error: "outside_tailnet", what_to_do: "Connect the violet observatory." };
    const calls: string[] = [], lines: string[] = [];
    const c = { get: vi.fn((p: string) => {
      calls.push(p);
      return Promise.resolve(failed === "rigs" || p.endsWith("/nodes") ? { status: 403, data: body } : { status: 200, data: kernel });
    }) };
    const exit = vi.fn(), attachShared = vi.fn();
    const cli = new Command().addCommand(tuiCommand({ stdoutIsTTY: true, stdinIsTTY: true, sharedTarget: () => target(c), attachShared, exit, err: (line) => lines.push(line) }));
    await cli.parseAsync(["node", "rig", "tui", "--shared"]);
    expect(calls).toContain(failed === "rigs" ? "/api/ps" : "/api/rigs/selected-instance-kernel/nodes");
    expect(lines.join("\n")).toContain(body.what_to_do);
    expect(exit).toHaveBeenCalledWith(1);
    expect(attachShared).not.toHaveBeenCalled();
  });
  it("permits the actual builtin terminal identity without inventing harness diagnostics", async () => {
    const result = await probeFrontDoor({ env: { OPENRIG_NODE_ID: "terminal-id" }, client: {
      get: () => Promise.resolve({ status: 200, data: { identity: { runtime: "terminal", agentRef: "builtin:terminal" }, permissionDrift: { enforcement: { state: "unknown" } } } }),
    } });
    expect(result).toEqual({ state: "ready" });
  });
  it("uses the selected daemon's binding, without creating a session", async () => {
    const c = client(kernel, [terminal]);
    expect(await target(c)).toBe("actual-terminal");
    expect(c.get.mock.calls.map(([p]) => p)).toEqual(["/api/ps", "/api/rigs/selected-instance-kernel/nodes"]);
  });
  it("distinguishes no kernel, no terminal, and a failed read", async () => {
    await expect(target(client([], []))).rejects.toThrow("No kernel");
    await expect(target(client(kernel, [{ ...terminal, runtime: "codex" }]))).rejects.toThrow("no bound shared terminal");
    await expect(target(client(kernel, [], 503))).rejects.toThrow("HTTP 503");
    await expect(target(client([...kernel, ...kernel], [terminal]))).rejects.toThrow("Multiple kernels");
  });
  it("does not attach a local namesake for a remote daemon", async () => {
    const c = { ...client(kernel, [terminal]), baseUrl: "http://other-machine:7433" };
    await expect(target(c)).rejects.toThrow("local hc core");
    expect(c.get).not.toHaveBeenCalled();
  });
  it("joins the existing terminal instead of launching another TUI", async () => {
    const attachShared = vi.fn(() => Promise.resolve(0));
    const launchTui = vi.fn(() => Promise.resolve(0));
    const exit = vi.fn();
    const cli = new Command().addCommand(tuiCommand({ stdoutIsTTY: true, stdinIsTTY: true, sharedTarget: () => Promise.resolve("actual-terminal"), attachShared, launchTui, exit, err: () => { /* noop */ } }));
    await cli.parseAsync(["node", "rig", "tui", "--shared"]);
    expect(attachShared).toHaveBeenCalledWith("actual-terminal");
    expect(launchTui).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(0);
  });
  it("tells the person how to detach from hc, not from tmux", async () => {
    const lines: string[] = [];
    const cli = new Command().addCommand(tuiCommand({ stdoutIsTTY: true, stdinIsTTY: true, sharedTarget: () => Promise.resolve("t"), attachShared: () => Promise.resolve(0), exit: () => { /* noop */ }, err: (l) => lines.push(l) }));
    await cli.parseAsync(["node", "rig", "tui", "--shared"]);
    const text = lines.join("\n");
    expect(text).toContain("Ctrl-\\ detaches");
    expect(text).not.toContain("Ctrl-b");
    const tuiCmd = must(cli.commands[0], "tui command");
    expect(must(tuiCmd.options.find((o) => o.long === "--shared"), "--shared option").description).toContain("detach with Ctrl-\\");
  });
  it("a piped shared request never attaches or resolves a target", async () => {
    const sharedTarget = vi.fn();
    const exit = vi.fn();
    const cli = new Command().addCommand(tuiCommand({ stdoutIsTTY: true, stdinIsTTY: false, sharedTarget, exit, err: () => { /* noop */ } }));
    await cli.parseAsync(["node", "rig", "tui", "--shared"]);
    expect(sharedTarget).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
  });

  describe("attaching the shared terminal", () => {
    const listing = (...addresses: string[]) => ({ code: 0, stdout: JSON.stringify({ machines: [], terminals: addresses.map((address) => ({ address })) }) });

    it("looks the terminal up by its seat label, then attaches plain, after `--`", async () => {
      const list = vi.fn<(args: string[]) => Promise<{ code: number; stdout: string }>>(() => Promise.resolve(listing("t7")));
      const attach = vi.fn<(args: string[]) => Promise<number>>(() => Promise.resolve(0));
      expect(await attachSharedTui("operator-human@kernel", { list, attach })).toBe(0);
      expect(must(list.mock.calls[0], "list call")[0]).toEqual(["ls", "--json", "--label", "openrig.seat=operator-human@kernel"]);
      expect(attach.mock.calls).toEqual([[["attach", "--", "t7"]]]);
    });

    it("hands back the exit code of the attach", async () => {
      expect(await attachSharedTui("k", { list: () => Promise.resolve(listing("t1")), attach: () => Promise.resolve(11) })).toBe(11);
    });

    it("attaches nothing when no live terminal, or several, carry the label", async () => {
      const attach = vi.fn(() => Promise.resolve(0));
      await expect(attachSharedTui("k", { list: () => Promise.resolve(listing()), attach })).rejects.toThrow("No live hc terminal carries the label openrig.seat=k");
      await expect(attachSharedTui("k", { list: () => Promise.resolve(listing("t1", "t2")), attach })).rejects.toThrow("2 hc terminals carry the label");
      expect(attach).not.toHaveBeenCalled();
    });

    it("says hc could not be read, for a failed or malformed listing", async () => {
      await expect(resolveSharedTerminal("k", { list: () => Promise.resolve({ code: 1, stdout: listing("t1").stdout }) })).rejects.toThrow("Cannot list hc terminals");
      await expect(resolveSharedTerminal("k", { list: () => Promise.resolve({ code: 0, stdout: "not json" }) })).rejects.toThrow("Cannot list hc terminals");
      await expect(resolveSharedTerminal("k", { list: () => Promise.resolve({ code: 0, stdout: "{}" }) })).rejects.toThrow("Cannot list hc terminals");
    });
  });
});
