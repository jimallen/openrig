import { afterEach, describe, expect, it } from "vitest";
import { composeHumanUpdates, attentionLines } from "../src/attention/attention-model.js";
import { localLines } from "../src/local-reading-lines.js";
import { parseCommand } from "../src/grammar.js";
import { renderScreen } from "../src/render.js";
import { createViewState } from "../src/state.js";
import { demoSnapshot } from "../src/demo-data.js";
import { displayTime, resolveTimeZone } from "../src/time.js";
import type { FleetSnapshot } from "../src/types.js";

// workspaces-9z6 (build-ux's zc4 survey): on a Europe/Berlin host the header read "last 2026-11-20 06:06:35 PST" at 15:06 CET, because an
// unset ui.timezone meant America/Los_Angeles; and the Feed printed raw ISO stamps ("2026-11-20T14:14:31.234Z", "Read at 2026-11-...Z").
// Now an unset zone is the host's, and every time these views print reads in the one local form.

const previousTz = process.env["TZ"];
afterEach(() => { if (previousTz === undefined) delete process.env["TZ"]; else process.env["TZ"] = previousTz; });

const DELIVERED = "2026-11-20T14:14:31.234Z";
const RAW_ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

describe("an unset timezone is the host's (workspaces-9z6)", () => {
  it.each(["Asia/Tokyo", "Europe/Berlin"])("with the host in %s, no setting and a failed read both mean the host zone", (zone) => {
    process.env["TZ"] = zone;
    expect(resolveTimeZone(null).timeZone).toBe(zone);
    expect(resolveTimeZone(null, true).warning).toContain(zone);
    expect(resolveTimeZone("Mars/Olympus").timeZone, "an invalid setting falls back to the host zone").toBe(zone);
    expect(createViewState({ instanceId: "z", getSnapshot: () => demoSnapshot() }).get().timeZone).toBe(zone);
    expect(displayTime(DELIVERED)).toBe(displayTime(DELIVERED, zone));
  });

  it("the header's last read is in the host zone (the survey's \"last 2026-11-20 06:06:35 PST\" on a Berlin host)", () => {
    process.env["TZ"] = "Europe/Berlin";
    const snap = demoSnapshot();
    const view = createViewState({ instanceId: "z", getSnapshot: () => snap });
    const header = renderScreen(view.get(), snap, { cols: 140, rows: 40, load: { inFlight: true, settled: true, lastSuccessAt: Date.parse("2026-11-20T14:06:35Z") } }).lines[0];
    if (header === undefined) throw new Error("Expected header line");
    expect(header).toContain("last 2026-11-20 15:06:35 GMT+1");
    expect(header).not.toContain("PST");
  });

  it("a host with no usable zone reads UTC", () => {
    process.env["TZ"] = "Mars/Olympus";
    expect(resolveTimeZone(null).timeZone).toBe("UTC");
  });

  it("the timezone help names the host default, not Los Angeles", () => {
    process.env["TZ"] = "Asia/Tokyo";
    const snap = demoSnapshot();
    const view = createViewState({ instanceId: "z", getSnapshot: () => snap });
    view.dispatch(parseCommand("timezone"));
    const help = renderScreen(view.get(), snap, { cols: 140, rows: 50 }).lines.join("\n");
    expect(help).not.toContain("America/Los_Angeles");
    expect(help).toMatch(/Default: this machine's timezone \(Asia\/Tokyo\)/);
  });
});

function feed(): FleetSnapshot {
  const snap = demoSnapshot();
  snap.attentionRead = composeHumanUpdates(null, { limit: 5, truncated: false, items: [{
    qitemId: "q-1", summary: "Release ready", body: "Release ready", humanDetail: null, destinationSession: "human@kernel", sourceSession: "exec-cos@openrig",
    tags: null, evidenceRef: null, deliveredAt: DELIVERED, deliveryReceipt: "r-1",
  }] }, "human-update:q-1");
  return snap;
}

describe("the Feed prints its times in the local form (workspaces-9z6)", () => {
  it("the list: each item's time and the Read at line", () => {
    const snap = feed();
    const state = { ...createViewState({ instanceId: "z", timeZone: "Europe/Berlin", getSnapshot: () => snap }).get(), section: "needs" as const };
    const text = attentionLines(state, snap, 160).map((l) => l.text).join("\n");
    expect(text).toContain("2026-11-20 15:14:31 GMT+1");
    if (!snap.attentionRead) throw new Error("Expected attentionRead");
    expect(text).toContain(`Read at ${displayTime(snap.attentionRead.readAt, "Europe/Berlin")}`);
    expect(text, text).not.toMatch(RAW_ISO);
  });

  it("an opened update: Observed and Delivered", () => {
    const snap = feed();
    const state = { ...createViewState({ instanceId: "z", timeZone: "Europe/Berlin", getSnapshot: () => snap }).get(), section: "needs" as const, attentionOpen: "human-update:q-1" };
    const text = attentionLines(state, snap, 160).map((l) => l.text).join("\n");
    expect(text).toContain("Observed: 2026-11-20 15:14:31 GMT+1");
    expect(text).toContain("Delivered: 2026-11-20 15:14:31 GMT+1");
    expect(text, text).not.toMatch(RAW_ISO);
  });

  it("control: a served value that is not a time is shown as served, never as \"time unknown\"", () => {
    const snap = feed();
    const firstItem = snap.attentionRead?.items[0];
    if (!firstItem) throw new Error("Expected first attention item");
    firstItem.at = "pending";
    const state = { ...createViewState({ instanceId: "z", timeZone: "Europe/Berlin", getSnapshot: () => snap }).get(), section: "needs" as const };
    expect(attentionLines(state, snap, 160).map((l) => l.text).join("\n")).toContain("· pending");
  });
});

describe("the local reading prints its read time in the local form (workspaces-9z6)", () => {
  it("Read at", () => {
    const lines = localLines({ request: { op: "list" }, busy: false, selected: 0, scroll: 0, result: { entries: [], readAt: DELIVERED } }, "Europe/Berlin");
    const text = lines.map((l) => l.text).join("\n");
    expect(text).toContain("Read at 2026-11-20 15:14:31 GMT+1");
    expect(text).not.toMatch(RAW_ISO);
  });
});
