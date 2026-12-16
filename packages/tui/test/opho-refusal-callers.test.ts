import { describe, expect, it } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";

// One row for each of the 39 /api calls through the shared GET/POST wrappers.
const callers: [string, (client: DaemonClient) => Promise<unknown>][] = [
  ["humanUpdates", c => c.humanUpdates()],
  ["connections", c => c.connections()],
  ["slackManifest", c => c.slackManifest()],
  ["fileRoots", c => c.fileRoots()],
  ["healthFindings", c => c.healthFindings()],
  ["restoreFleet", c => c.restoreFleet()],
  ["restoreFleetStatus", c => c.restoreFleetStatus("attempt")],
  ["cancelRestoreFleet", c => c.cancelRestoreFleet("attempt")],
  ["rigGraph", c => c.rigGraph("rig")],
  ["ps", c => c.ps()],
  ["rigsSummary", c => c.rigsSummary()],
  ["rigNodes", c => c.rigNodes("rig")],
  ["reviewAgents", c => c.reviewAgents()],
  ["specsLibrary", c => c.specsLibrary()],
  ["rigSpec", c => c.rigSpec("rig")],
  ["specLibraryReview", c => c.specLibraryReview("spec")],
  ["projects", c => c.projects()],
  ["scopesDetailed", c => c.scopesDetailed()],
  ["execution", c => c.execution()],
  ["sliceDetail", c => c.sliceDetail("slice")],
  ["queueRecentTransitions", c => c.queueRecentTransitions({ kind: "instance" })],
  ["queueAttention", c => c.queueAttention()],
  ["queueBlocked", c => c.queueBlocked()],
  ["queueInProgress", c => c.queueInProgress()],
  ["queuePending", c => c.queuePending()],
  ["queueRecentlyFinished", c => c.queueRecentlyFinished()],
  ["humanAttention", c => c.humanAttention()],
  ["queueItem", c => c.queueItem("item")],
  ["reviewRig", c => c.reviewRig()],
  ["reviewFleet", c => c.reviewFleet()],
  ["attentionAggregate", c => c.attentionAggregate()],
  ["parkedDiagnosis", c => c.parkedDiagnosis("rig")],
  ["rigStatus", c => c.rigStatus("rig")],
  ["streamList", c => c.streamList()],
  ["streamLatest", c => c.streamLatest()],
  ["terminalViews", c => c.terminalViews()],
  ["previewTerminal", c => c.previewTerminal("view")],
  ["openTerminal", c => c.openTerminal("view")],
  ["launchNode", c => c.launchNode("rig", "operator.agent")],
];

describe("refusal guidance at every TUI shared transport caller", () => {
  it("enumerates all 39 /api call sites", () => { expect(callers).toHaveLength(39); });
  it.each(callers)("%s preserves the refusal guidance", async (_name, call) => {
    const hint = "Connect this host to the private network before retrying.";
    const calls: string[] = [];
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl: (url) => {
      calls.push((typeof url === "string" ? url : url instanceof URL ? url.href : url.url));
      return Promise.resolve(new Response(JSON.stringify({ error: "outside_tailnet", what_to_do: hint }), { status: 403 }));
    } });
    const result = call(client);
    expect(calls).toHaveLength(1);
    await expect(result).rejects.toThrow(hint);
  });
});
