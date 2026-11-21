// workspaces-qjz — the Connections page prints two Slack states the daemon serves as hyphenated tokens: the last check's
// ready-at-check (connections-projection.ts latestVerification) and the inbound socket's not-configured (slack-subsystem.ts
// inert status). Both read with spaces; every other Connections and config state the daemon serves is a word already.
import { describe, expect, it } from "vitest";
import { renderScreen } from "../src/render.js";
import { createViewState, emptySnapshot } from "../src/state.js";
import { parseCommand } from "../src/grammar.js";
import { inboundValue } from "../src/connections/connections-model.js";
import type { FleetSnapshot } from "../src/types.js";

type Connections = NonNullable<FleetSnapshot["connections"]>;

function connections(inboundState: string, verification: string, inboundDelivery?: string): Connections {
  return {
    observedAt: "2031-03-04T16:00:00Z", home: "/fixture-home", pid: 1, settingsSource: null, settings: [],
    configSource: { state: "file", path: "/fixture-home/gateway/slack.json" },
    configuration: { enabled: true, channel: "C1", inboundDestination: "ops@alpha", outboundDestinations: [], postLevel: "NOTICE", interruptLevel: "ALERT", botToken: "resolved", appToken: "resolved" },
    running: { state: "active", activatedAt: null, outboundReady: true, inboundReady: false, inboundState, applied: "matching", ...(inboundDelivery ? { inboundDelivery } : {}) },
    state: "unverified", nextAction: "rig slack verify --json",
    verification: { state: verification, at: verification === "unverified" ? null : "2031-03-04T15:00:00Z", actor: "ops@alpha" },
    registry: { state: "available", path: null }, humans: [],
  };
}

function screen(c: Connections): string {
  const snap: FleetSnapshot = { ...emptySnapshot(), connections: c };
  const view = createViewState({ instanceId: "qjz", getSnapshot: () => snap });
  view.dispatch(parseCommand("connections"));
  return renderScreen(view.get(), snap, { cols: 200, rows: 80 }).lines.join("\n");
}

const lineOf = (text: string, label: string) => text.split("\n").find((l) => l.includes(`${label}:`)) ?? "";

describe("Connections reads the daemon's Slack states in words", () => {
  it("a check that found Slack ready reads 'ready at check', and an unconfigured socket 'not configured'", () => {
    const text = screen(connections("not-configured", "ready-at-check"));
    expect(lineOf(text, "last check")).toMatch(/last check:\s+ready at check · /);
    expect(lineOf(text, "inbound")).toMatch(/inbound:\s+not configured\s*$/);
    expect(text).not.toMatch(/ready-at-check|not-configured/);
  });

  it("the inbound state reads in words beside a delivery word too", () => {
    expect(inboundValue(connections("not-configured", "unverified", "socket-mode-disabled").running))
      .toBe("not configured; Socket Mode disabled in the Slack app settings");
    expect(inboundValue(connections("not-configured", "unverified", "no-server-pings").running)).toBe("not configured; no server pings");
    expect(inboundValue(connections("not-configured", "unverified", "events-missing").running)).toBe("not configured; events missing since unknown");
  });

  it("an open request keeps the queue state the operator types into the CLI: in-progress, hyphen and all", () => {
    // workspaces-0ol: stateWords is for display-only states; a queue state is typed back (rig queue list --state in-progress)
    const c = connections("connected", "unverified");
    c.humans = [{ entityId: "h1", address: "alex@external", displayName: "Alex", deliveryClass: "A", availability: "available", excluded: false, bindings: [] }];
    const snap: FleetSnapshot = { ...emptySnapshot(), connections: c, inProgress: [{ qitemId: "request-1", sourceSession: "orch@demo",
      destinationSession: "alex@external", state: "in-progress", blockedOn: null, handedOffTo: null, tier: null, tags: null,
      summary: "fixture decision", body: "", claimedAt: null, tsUpdated: "2031-03-04T15:00:00Z" }] };
    const view = createViewState({ instanceId: "qjz", getSnapshot: () => snap });
    view.dispatch(parseCommand("connections"));
    const text = renderScreen(view.get(), snap, { cols: 200, rows: 80 }).lines.join("\n");
    expect(lineOf(text, "Open request in loaded window")).toMatch(/request-1 · from orch@demo · in-progress\s*$/);
  });

  it("states that are words already read as served", () => {
    const text = screen(connections("disconnected", "failed"));
    expect(lineOf(text, "last check")).toMatch(/last check:\s+failed · /);
    expect(lineOf(text, "inbound")).toMatch(/inbound:\s+disconnected\s*$/);
  });
});
