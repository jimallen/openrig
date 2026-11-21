// workspaces-0q2g: two more lines that showed the operator the daemon's tokens where it means words. The spec detail's
// provenance printed the library read's sourceState verbatim ("user library · library_item"), and the startup seat list printed
// the daemon's observed seat state verbatim ("operator.agent · transport_unavailable", "· attention_required"). Both are
// rendered here the way the TUI draws them: the spec detail through renderScreen, the startup list through the StartupController
// reading a fake daemon on its routes.
import { describe, expect, it } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { StartupController, startupLines, type StartupSeat } from "../src/startup.js";
import { createViewState, emptySnapshot } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import { stripAnsi } from "../src/theme.js";
import type { FleetSnapshot, ViewState } from "../src/types.js";

const SNAKE = /\b[a-z]+(?:_[a-z]+)+\b/;

function specScreen(sourceState: "draft" | "file_preview" | "library_item"): string[] {
  const snap: FleetSnapshot = {
    ...emptySnapshot(), specsLoaded: true,
    specs: [{ name: "asker", kind: "agent", version: "0.1.0", sourceType: "user_file", sourceState, sourcePath: "/s/asker.yaml", relativePath: "agents/asker.yaml" }],
  };
  const state: ViewState = { ...createViewState({ instanceId: "fixture", getSnapshot: () => snap }).get(), section: "specs", drill: [{ kind: "spec", name: "asker", specKind: "agent" }] };
  return renderScreen(state, snap, { cols: 160, rows: 60 }).lines.map(stripAnsi);
}

describe("a spec's provenance reads in words (workspaces-0q2g, render.ts provenance line)", () => {
  it.each([
    ["library_item", "library item"],
    ["file_preview", "file preview"],
    ["draft", "draft"],
  ] as const)("sourceState %s reads '%s'", (sourceState, words) => {
    const lines = specScreen(sourceState);
    const provenance = lines.filter((l) => /provenance/.test(l));
    expect(provenance).toHaveLength(1);
    expect(provenance[0]).toMatch(new RegExp(`provenance:?\\s+user library · ${words}\\s*(┃|$)`));
    expect(lines.filter((l) => SNAKE.test(l))).toEqual([]);
  });
});

function startupWith(states: string[]) {
  const seats: StartupSeat[] = states.map((state, i) => ({
    nodeId: `n${i}`, logicalId: `dev.s${i}`, runtime: "claude-code", model: null, revision: `rev${i}`, hasHistory: true,
    intendedAction: "resume-original", freshRequired: false, tokenState: "present",
    observed: { state, detail: `detail ${i}`, sessionName: `dev-s${i}@fixture` },
  }));
  const fetchImpl: typeof fetch = (input) => {
    const route = new URL(input instanceof Request ? input.url : input.toString()).pathname;
    return Promise.resolve(route === "/api/rigs/summary"
      ? Response.json([{ id: "r1", name: "fixture" }])
      : Response.json({ rigId: "r1", rigName: "fixture", seats }));
  };
  const client = new DaemonClient({ baseUrl: "http://127.0.0.1:1", fetchImpl });
  return new StartupController({ client, home: "/private/instance", startDaemon: async () => {}, onWork: () => {}, onNative: async () => {}, onChange: () => {},
    probe: () => Promise.resolve(JSON.stringify({ state: "up" })) });
}

describe("the startup seat list names each seat's state in words (workspaces-0q2g, startup.ts seat line)", () => {
  it("needs you for a seat that needs a person; every other observed state in plain words", async () => {
    const controller = startupWith(["running", "stopped", "unverified", "transport_unavailable", "attention_required"]);
    await controller.open(); await controller.key("enter");
    const rows = startupLines(controller.state).map((l) => l.text).filter((t) => /dev\.s\d/.test(t) && t.includes(" · resume-original"));
    expect(rows.map((t) => t.replace(/^[▶ ] /, ""))).toEqual([
      "dev.s0 · running · resume-original",
      "dev.s1 · stopped · resume-original",
      "dev.s2 · unverified · resume-original",
      "dev.s3 · transport unavailable · resume-original",
      "dev.s4 · needs you · resume-original",
    ]);
    expect(startupLines(controller.state).map((l) => l.text).filter((t) => SNAKE.test(t))).toEqual([]);
  });
});
