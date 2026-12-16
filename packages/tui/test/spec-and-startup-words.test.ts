// workspaces-0q2g: two more lines that showed the operator the daemon's tokens where it means words. The spec detail's
// provenance printed the library read's sourceState verbatim ("user library · library_item"), and the startup seat list printed
// the daemon's observed seat state verbatim ("operator.agent · transport_unavailable", "· attention_required"). Both are
// rendered here the way the TUI draws them: the spec detail through renderScreen, the startup list through the StartupController
// reading a fake daemon on its routes.
import { describe, expect, it } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { StartupController } from "../src/startup.js";
import { startupLines, type StartupSeat } from "../src/startup-lines.js";
import { createViewState, emptySnapshot } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import { stripAnsi } from "../src/theme.js";
import type { FleetSnapshot, ViewState } from "../src/types.js";

const SNAKE = /\b[a-z]+(?:_[a-z]+)+\b/;
// review N1: the startup list's tokens may also be kebab (resume-original); a word joined by "-" or "_" is a token there
const TOKEN = /\b[a-z]+(?:[_-][a-z]+)+\b/;

function specScreen(sourceState: "draft" | "file_preview" | "library_item" | undefined): string[] {
  const snap: FleetSnapshot = {
    ...emptySnapshot(), specsLoaded: true,
    specs: [{ name: "asker", kind: "agent", version: "0.1.0", sourceType: "user_file", ...(sourceState ? { sourceState } : {}), sourcePath: "/s/asker.yaml", relativePath: "agents/asker.yaml" }],
  };
  const state: ViewState = { ...createViewState({ instanceId: "fixture", getSnapshot: () => snap }).get(), section: "specs", drill: [{ kind: "spec", name: "asker", specKind: "agent" }] };
  return renderScreen(state, snap, { cols: 160, rows: 60 }).lines.map(stripAnsi);
}

describe("a spec's provenance reads in words (workspaces-0q2g, render.ts provenance line)", () => {
  it("review N3: a library read that serves no sourceState says so in words", () => {
    const lines = specScreen(undefined);
    expect(lines.filter((l) => l.includes('provenance'))).toEqual([expect.stringMatching(/provenance:?\s+user library · source state not served\s*(┃|$)/)]);
  });

  it.each([
    ["library_item", "library item"],
    ["file_preview", "file preview"],
    ["draft", "draft"],
  ] as const)("sourceState %s reads '%s'", (sourceState, words) => {
    const lines = specScreen(sourceState);
    const provenance = lines.filter((l) => l.includes('provenance'));
    expect(provenance).toHaveLength(1);
    expect(provenance[0]).toMatch(new RegExp(`provenance:?\\s+user library · ${words}\\s*(┃|$)`));
    expect(lines.filter((l) => SNAKE.test(l))).toEqual([]);
  });
});

function startupWith(seatsServed: [state: string, intendedAction: string][]) {
  const seats: StartupSeat[] = seatsServed.map(([state, intendedAction], i) => ({
    nodeId: `n${String(i)}`, logicalId: `dev.s${String(i)}`, runtime: "claude-code", model: null, revision: `rev${String(i)}`, hasHistory: true,
    intendedAction, freshRequired: false, tokenState: "present",
    observed: { state, detail: `detail ${String(i)}`, sessionName: `dev-s${String(i)}@fixture` },
  }));
  const fetchImpl: typeof fetch = (input) => {
    const route = new URL(input instanceof Request ? input.url : input.toString()).pathname;
    return Promise.resolve(route === "/api/rigs/summary"
      ? Response.json([{ id: "r1", name: "fixture" }])
      : Response.json({ rigId: "r1", rigName: "fixture", seats }));
  };
  const client = new DaemonClient({ baseUrl: "http://127.0.0.1:1", fetchImpl });
  return new StartupController({ client, home: "/private/instance", startDaemon: async () => { /* noop */ }, onWork: () => { /* noop */ }, onNative: async () => { /* noop */ }, onChange: () => { /* noop */ },
    probe: () => Promise.resolve(JSON.stringify({ state: "up" })) });
}

describe("the startup seat list names each seat's state in words (workspaces-0q2g, startup.ts seat line)", () => {
  it("needs you for a seat that needs a person; every other observed state in plain words", async () => {
    const controller = startupWith([["running", "resume-original"], ["stopped", "fresh-primed"], ["unverified", "awaiting-decision"],
      ["transport_unavailable", "resume-original"], ["attention_required", "some-new-action"]]);
    await controller.open(); await controller.key("enter");
    const rows = startupLines(controller.state).map((l) => l.text).filter((t) => /^[▶ ] dev\.s\d · /.test(t));
    // review N1: what startup intends for a seat with history reads as `rig start` words it (cli start.ts)
    expect(rows.map((t) => t.replace(/^[▶ ] /, ""))).toEqual([
      "dev.s0 · running · ready to resume",
      "dev.s1 · stopped · fresh start",
      "dev.s2 · unverified · will ask before fresh",
      "dev.s3 · transport unavailable · ready to resume",
      "dev.s4 · needs you · some new action",
    ]);
    expect(rows.filter((t) => TOKEN.test(t)), "no snake or kebab token on a seat row").toEqual([]);
    // the whole screen: no snake_case token (a runtime's name, claude-code, is a name and stays)
    expect(startupLines(controller.state).map((l) => l.text).filter((t) => SNAKE.test(t))).toEqual([]);
  });
});
