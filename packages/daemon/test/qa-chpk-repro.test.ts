import { expect, it } from "vitest";
import { HcClient, type HcTerminal } from "../src/adapters/hc-client.js";
import { HcHost, hcTerminalName } from "../src/adapters/hc-host.js";
import { createPlacementNameRestorer } from "../src/adapters/hc-placement-names.js";
import { HcPlacement } from "../src/adapters/hc-placement.js";
import type { AppLayout, AppPort } from "../src/domain/terminal/herdr-app-port.js";

// Model the app behavior documented in hc-placement.ts: a carried unknown tab id makes a new numbered tab.
// This fake is not evidence of what the live app actually did.
class FakeApp implements AppPort {
  tabs = ["cos", "build", "verify"].map(name => ({ id: `rig:eztrack/${name}`, name, terminals: [] as { terminal: string; pane: string }[] }));
  layout(): Promise<AppLayout> { return Promise.resolve({ spaces: [{ id: "rig:eztrack", name: "rig:eztrack", tabs: this.tabs }] }); }
  place(labels: Record<string, string>, address: string) {
    const id = labels["herdr.tab"];
    if (!id) return;
    let tab = this.tabs.find(t => t.id === id);
    if (!tab) { tab = { id, name: String(this.tabs.length + 1), terminals: [] }; this.tabs.push(tab); }
    tab.terminals.push({ terminal: address, pane: `p-${address}` });
  }
  renameSpace(): Promise<void> { return Promise.resolve(); }
  renameTab(id: string, name: string): Promise<void> { const tab = this.tabs.find(t => t.id === id); if (tab) tab.name = name; return Promise.resolve(); }
  openSpace(): Promise<never> { return Promise.reject(new Error("not used")); }
  openTab(): Promise<never> { return Promise.reject(new Error("not used")); }
  splitPane(): Promise<never> { return Promise.reject(new Error("not used")); }
  selectTab(): Promise<never> { return Promise.reject(new Error("not used")); }
  parkTerminal(): Promise<never> { return Promise.reject(new Error("not used")); }
}
class FakeCore extends HcClient {
  private readonly app: FakeApp;
  private readonly oldTab: string;
  private readonly where: string | undefined;
  private live: HcTerminal | undefined;
  constructor(app: FakeApp, oldTab: string, where?: string) {
    super("/not-used");
    this.app = app;
    this.oldTab = oldTab;
    this.where = where;
  }
  override call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (method === "terminal.get") return Promise.resolve((this.live ?? { address: "old", name: hcTerminalName("verify-qa@eztrack"), state: "finished", labels: { "herdr.space": "rig:eztrack", "herdr.tab": this.oldTab, ...(this.where ? { where: this.where } : {}) } }) as HcTerminal as T);
    if (method === "terminal.run") {
      this.live = { address: "new", name: hcTerminalName("verify-qa@eztrack"), state: "live", labels: { ...(params["labels"] as Record<string, string>) }, keep: false } as HcTerminal;
      this.app.place(this.live.labels, "new"); return Promise.resolve({ address: "new" } as T);
    }
    if (method === "terminal.label" && this.live) {
      Object.assign(this.live.labels, params["labels"]); this.app.place(this.live.labels, "new"); return Promise.resolve(this.live as T);
    }
    return Promise.reject(new Error(`unexpected ${method}`));
  }
}
async function restore(oldTab: string) {
  const app = new FakeApp();
  const host = new HcHost(new FakeCore(app, oldTab), { daemonEnv: { SHELL: "/bin/sh" }, placementNames: createPlacementNameRestorer(app) });
  const result = await host.createSession("verify-qa@eztrack", "/w", { OPENRIG_NODE_ID: "n1", OPENRIG_SESSION_NAME: "verify-qa@eztrack" });
  expect(result.ok).toBe(true);
  return app;
}
it("workspaces-chpk control: a still-present tab does not make a new one", async () => {
  const app = await restore("rig:eztrack/verify");
  expect(app.tabs.map(t => t.name)).toEqual(["cos", "build", "verify"]);
  expect(app.tabs[2]?.terminals.map(t => t.terminal)).toEqual(["new"]);
});
it("workspaces-chpk: a stale carried tab must not recreate an extra numbered tab", async () => {
  const app = await restore("rig:eztrack/retired");
  expect(app.tabs.map(t => t.name)).toEqual(["cos", "build", "verify"]);
});
it("does not restore a retired tab's saved name after dropping that tab", async () => {
  const app = new FakeApp();
  const host = new HcHost(new FakeCore(app, "rig:eztrack/retired", "rig:eztrack / retired"), { daemonEnv: { SHELL: "/bin/sh" }, placementNames: createPlacementNameRestorer(app, { timeoutMs: 20, intervalMs: 1 }) });
  expect(await host.createSession("verify-qa@eztrack", "/w", { OPENRIG_NODE_ID: "n1", OPENRIG_SESSION_NAME: "verify-qa@eztrack" })).toEqual({ ok: true });
  expect(app.tabs.map(t => t.name)).toEqual(["cos", "build", "verify"]);
});
it("places the relaunched seat in its planned tab after dropping the retired tab", async () => {
  const app = new FakeApp();
  const core = new FakeCore(app, "rig:eztrack/retired");
  const host = new HcHost(core, { daemonEnv: { SHELL: "/bin/sh" }, placementNames: createPlacementNameRestorer(app) });
  expect(await host.createSession("verify-qa@eztrack", "/w", { OPENRIG_NODE_ID: "n1", OPENRIG_SESSION_NAME: "verify-qa@eztrack" })).toEqual({ ok: true });
  expect(await new HcPlacement(core, app).show("verify-qa@eztrack", "eztrack", "verify")).toMatchObject({ outcome: "shown" });
  expect(app.tabs.map(t => t.name)).toEqual(["cos", "build", "verify"]);
  expect(app.tabs[2]?.terminals.map(t => t.terminal)).toEqual(["new"]);
});
