import { describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { tuiCommand } from "../src/commands/tui.js";
import { sharedTuiTarget } from "../src/shared-tui.js";

const hint = "Resolve shared-dashboard peer trust.";
const refusal = { error: "outside_tailnet", message: "Denied", what_to_do: hint };
const kernel = [{ rigId: "kernel-id", rigName: "kernel" }];
const terminal = [{ logicalId: "operator.human", runtime: "terminal", canonicalSessionName: "terminal-id", tmuxAttachCommand: "hc attach terminal-id" }];
type Site = "rigs" | "nodes";

function fixture(site: Site, body: unknown = refusal) {
  const calls: string[] = [];
  const client = {
    get: <T>(path: string): Promise<{ status: number; data: T }> => {
      calls.push(path);
      if ((site === "rigs" && path === "/api/ps") || (site === "nodes" && path.endsWith("/nodes"))) {
        return Promise.resolve({ status: 403, data: body as T });
      }
      return Promise.resolve({ status: 200, data: (path === "/api/ps" ? kernel : terminal) as T });
    },
  };
  return { client, calls };
}

describe("shared dashboard lookup refusals", () => {
  it.each(["rigs", "nodes"] as const)("reports guidance for %s lookup and never attaches", async (site) => {
    const { client, calls } = fixture(site);
    const output: string[] = [];
    const attach = vi.fn(() => Promise.resolve(0));
    const exit = vi.fn();
    const cli = new Command().addCommand(tuiCommand({ stdoutIsTTY: true, stdinIsTTY: true,
      sharedTarget: () => sharedTuiTarget(client), attachShared: attach, exit, err: (line) => { output.push(line); } }));
    await cli.parseAsync(["node", "rig", "tui", "--shared"]);
    expect(calls).toEqual(site === "rigs" ? ["/api/ps"] : ["/api/ps", "/api/rigs/kernel-id/nodes"]);
    expect(exit).toHaveBeenCalledWith(1);
    expect(attach).not.toHaveBeenCalled();
    expect(output.join("\n")).toContain(hint);
  });

  it.each(["rigs", "nodes"] as const)("keeps the previous no-hint %s lookup error", async (site) => {
    const { client } = fixture(site, { error: "unavailable" });
    await expect(sharedTuiTarget(client)).rejects.toMatchObject({ message: site === "rigs"
      ? "Cannot read rigs (HTTP 403); run rig status."
      : "Cannot read kernel terminals (HTTP 403); run rig status." });
  });
});
