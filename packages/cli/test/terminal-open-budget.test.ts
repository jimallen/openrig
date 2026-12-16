// A real open is several app round trips, so `rig terminal open` runs on its own budget (45 s), not the client's 5 s read
// default. Real pieces: the CLI command, DaemonClient over HTTP, the daemon's terminal route, the app provider and the composer.
// Faked: the app (an AppPort whose every command takes 450 ms, as a loaded app might), so the 17-seat, two-page open takes
// longer than the 5 s default and still completes. The positive control is the elapsed time itself.
import { serve } from "@hono/node-server";
import { Hono, type ContextVariableMap } from "hono";
import type {} from "../../daemon/src/routes/app-context.js";
import { stubOf } from "../../daemon/test/helpers/tmux-stub.js";
import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { terminalCommand } from "../src/commands/terminal.js";
import type { TerminalDeps } from "../src/commands/terminal.js";
import type { AppLayout, AppPort } from "../../daemon/src/adapters/hc-placement.js";
import { HERDR_APP_PANES_PER_PAGE, HerdrAppProvider } from "../../daemon/src/domain/terminal/herdr-app-provider.js";
import { composeView } from "../../daemon/src/domain/terminal/view-composer.js";
import { hcViewPaneCommands } from "../../daemon/src/adapters/hc-view-pane-commands.js";
import { terminalRoutes } from "../../daemon/src/routes/terminal.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

describe("terminal open request budget", () => {
  it("waits for a slow multi-page open instead of abandoning a delivered one", async () => {
    const commands: string[] = [];
    const spaces: AppLayout["spaces"] = [];
    let seq = 0;
    const slow = () => new Promise<void>(resolve => setTimeout(resolve, 450));
    const addTab = async (command: string, spaceId: string | undefined, spaceName: string) => {
      commands.push(command);
      await slow();
      const id = ++seq;
      let space = spaces.find(s => s.id === spaceId);
      if (!space) { space = { id: `sp${String(id)}`, name: spaceName, tabs: [] }; spaces.push(space); }
      space.tabs.push({ id: `tb${String(id)}`, name: "t", terminals: [{ terminal: `t${String(id)}`, pane: `pn${String(id)}` }] });
      return { space: space.id, tab: `tb${String(id)}`, terminal: `t${String(id)}` };
    };
    const appPort: AppPort = {
      layout: () => Promise.resolve({ spaces: structuredClone(spaces) }),
      openSpace: async (spec) => addTab("openSpace", undefined, spec.name),
      openTab: async (spec) => addTab("openTab", spec.space, ""),
      splitPane: async () => { commands.push("splitPane"); await slow(); return { pane: `pn${String(++seq)}` }; },
      selectTab: async () => { commands.push("selectTab"); await slow(); },
      renameSpace: () => Promise.reject(new Error("not used")),
      renameTab: () => Promise.reject(new Error("not used")),
      parkTerminal: () => Promise.reject(new Error("not used")),
    };
    const provider = new HerdrAppProvider(appPort, hcViewPaneCommands);
    const view = composeView("rig:owned-rig", Array.from({ length: 17 }, (_, index) => ({
      seat: `agent-${String(index)}@owned-rig`, label: `Agent ${String(index)}`, tmuxSession: `owned-${String(index)}`,
      host: null, alive: true, readOnly: false,
    })), { resolveHost: () => null, panesPerPage: HERDR_APP_PANES_PER_PAGE, paneCommands: hcViewPaneCommands });
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("terminalService", stubOf<NonNullable<ContextVariableMap["terminalService"]>>({
        openView: () => provider.openView(view),
        status: async () => ({ providers: [{ name: "herdr-app", status: { provider: "herdr-app", available: true, capabilities: {} }, liveness: await provider.liveness() }] }),
      }));
      await next();
    });
    app.route("/api/terminal", terminalRoutes());
    const httpServer = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    if (!httpServer.listening) await new Promise<void>(resolve => httpServer.once("listening", resolve));
    const port = (httpServer.address() as { port: number }).port;
    const deps: TerminalDeps = {
      lifecycleDeps: asLifecycleDeps({
        exists: () => true,
        readFile: () => JSON.stringify({ pid: process.pid, port, host: "127.0.0.1", db: "owned", startedAt: new Date().toISOString() }),
        isProcessAlive: () => true,
        fetch: () => Promise.resolve({ ok: true }),
      }),
      clientFactory: baseUrl => new DaemonClient(baseUrl),
      columns: () => Promise.resolve(undefined),
    };
    const command = new Command();
    command.addCommand(terminalCommand(deps));
    const originalExit = process.exitCode;
    process.exitCode = undefined;
    const log = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    const startedAt = Date.now();
    try {
      await command.parseAsync(["terminal", "open", "owned-rig", "--json"], { from: "user" });
      const elapsed = Date.now() - startedAt;
      expect(process.exitCode).toBeUndefined();
      const result = JSON.parse(String(log.mock.calls[0]?.[0])) as { opened: unknown[]; pages: number };
      expect(result.opened).toHaveLength(17);
      expect(result.pages).toBe(2);
      expect(commands.filter(c => c === "openSpace")).toHaveLength(1);
      expect(commands.filter(c => c === "openTab")).toHaveLength(1);
      expect(elapsed, "longer than the client's 5 s read default, or the budget is not what is tested").toBeGreaterThan(5_000);
    } finally {
      process.exitCode = originalExit;
      log.mockRestore();
      if ("closeAllConnections" in httpServer) httpServer.closeAllConnections();
      await new Promise<void>(resolve => httpServer.close(() => { resolve(); }));
    }
  }, 60_000);
});
