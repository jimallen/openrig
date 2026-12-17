// workspaces-ztzw: end-to-end real `rig tui` proof via startTuiHarness (the one safe driver).
// Exercises:
//  1) Real private daemon POST /api/mission-control/action (one local transport:v1 + one relayed relay:v1)
//     → SQLite → SliceDetailProjector → GET /api/slices/harness-slice → real TUI Slice Detail (RULING + TOUCHED).
//  2) Local-only Mission Control action → real TUI Slice Detail renders identically to before (no relayed/unverified/provenance).
//  3) RECENT list and Recent event detail in the real TUI (via daemonAnswers for GET /api/queue/recent-transitions).
import { afterEach, describe, expect, it } from "vitest";
import { MAX_LOAD_SCALE } from "../../daemon/test/helpers/wait-timeout.js";
import { canRunTuiHarness, PAST_STARTUP, startTuiHarness, STOP_MS, type TuiHarness } from "./helpers/tui-harness.js";

const SCREEN_MS = 30_000;
const ROW_MS = (120_000 + 8 * SCREEN_MS + STOP_MS) * MAX_LOAD_SCALE;

function command(h: TuiHarness, text: string): void {
  for (const c of text) h.keys(c === " " ? "space" : c);
  h.keys("enter");
}

async function openSliceDetail(h: TuiHarness): Promise<string> {
  await h.waitForScreen(PAST_STARTUP, SCREEN_MS, "the command line, past the Startup screen");
  command(h, "projects");
  await h.waitForScreen(/harness-project/, SCREEN_MS, "the project list");
  h.keys("right");
  h.keys("enter");
  await h.waitForScreen(/Choose a mission/, SCREEN_MS, "the project's missions");
  h.keys("down");
  h.keys("enter");
  await h.waitForScreen(/┗━ ⊙ harness-slice/, SCREEN_MS, "the mission's slice row");
  h.keys("down");
  h.keys("enter");
  return h.waitForScreen(/RULING/, SCREEN_MS, "the slice detail's RULING card");
}

const cards = (screen: string): string =>
  screen.split("\n").map((l) => l.replace(/^[^┃]*┃/, "").replace(/[│┌┐└┘─]+/g, " ").replace(/\s+/g, " ").trim()).join("\n");

async function firstSliceQitemId(daemonUrl: string): Promise<string> {
  const res = await fetch(`${daemonUrl}/api/queue/list?all=true`);
  if (!res.ok) throw new Error(`GET /api/queue/list failed: ${String(res.status)}`);
  const items = await res.json() as { qitemId?: string }[];
  const id = items[0]?.qitemId;
  if (!id) throw new Error("expected sliceQitem to seed at least one qitem");
  return id;
}

async function postMissionControlAction(
  daemonUrl: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
): Promise<void> {
  const res = await fetch(`${daemonUrl}/api/mission-control/action`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`POST /api/mission-control/action failed (${String(res.status)}): ${await res.text()}`);
  }
}

describe.skipIf(!canRunTuiHarness())("workspaces-ztzw: real TUI shows relayed Mission Control actions as relayed and unverified", () => {
  let h: TuiHarness | null = null;
  afterEach(async () => { await h?.stop(); h = null; }, ROW_MS);

  it("Slice Detail (real daemon write → SQLite → HTTP → real TUI): RULING and TOUCHED mark relay:v1 and keep local actors unchanged", async () => {
    h = await startTuiHarness({ cols: 160, rows: 60, projectFixture: "harness-project", sliceQitem: true });
    const qitemId = await firstSliceQitemId(h.daemon.baseUrl);

    await postMissionControlAction(
      h.daemon.baseUrl,
      { "X-OpenRig-Session": "local-op@scratch" },
      { verb: "annotate", qitemId, annotation: "local check" },
    );
    await postMissionControlAction(
      h.daemon.baseUrl,
      {
        "X-OpenRig-Session": "peer-op@peer-rig@sparky",
        "X-OpenRig-Relay": "sparky",
        "X-OpenRig-Provenance": "transport:v1",
      },
      { verb: "approve", qitemId, reason: "relayed sign-off" },
    );

    const transitionsRes = await fetch(`${h.daemon.baseUrl}/api/queue/${encodeURIComponent(qitemId)}/transitions`);
    expect(transitionsRes.ok).toBe(true);
    const transitionsPayload: unknown = await transitionsRes.json();
    const transitions: unknown[] = Array.isArray(transitionsPayload) ? transitionsPayload : [];
    const doneTransition = transitions.find(
      (t): t is Record<string, unknown> => typeof t === "object" && t !== null && Reflect.get(t, "state") === "done",
    );
    expect(doneTransition?.["actorSession"]).toBe("peer-op@peer-rig@sparky");
    expect(doneTransition?.["identityProvenance"]).toBe("relay:v1");

    const card = cards(await openSliceDetail(h));
    expect(card).toContain("peer-op@peer-rig@sparky (relayed, unverified)");
    expect(card).toContain("provenance: relayed — asserted one hop away, not verified here");
    expect(card).toContain("actor: local-op@scratch");
    expect(card).not.toContain("local-op@scratch (relayed");
    // workspaces-ztzw fix: TOUCHED also marks the relayed actor because the MC approve transition is stamped relay:v1.
    const touchedIdx = card.indexOf("TOUCHED");
    expect(touchedIdx).toBeGreaterThan(-1);
    expect(card.slice(touchedIdx)).toContain("peer-op@peer-rig@sparky (relayed, unverified)");
  }, ROW_MS);

  it("Slice Detail (local-only action): renders actor as before with no relayed, unverified, or provenance words", async () => {
    h = await startTuiHarness({ cols: 160, rows: 60, projectFixture: "harness-project", sliceQitem: true });
    const qitemId = await firstSliceQitemId(h.daemon.baseUrl);

    await postMissionControlAction(
      h.daemon.baseUrl,
      { "X-OpenRig-Session": "local-op@scratch" },
      { verb: "approve", qitemId, reason: "local sign-off" },
    );

    const card = cards(await openSliceDetail(h));
    expect(card).toContain("actor: local-op@scratch");
    expect(card).toContain("decision: local sign-off");
    expect(card).not.toContain("relayed");
    expect(card).not.toContain("unverified");
    expect(card).not.toContain("provenance:");
  }, ROW_MS);

  it("RECENT list and Recent event detail: marks relay:v1 as relayed and unverified while leaving local rows unchanged", async () => {
    const recentPayload = [
      {
        transitionId: 901,
        qitemId: "q-relayed",
        ts: "2026-12-06T10:01:00.000Z",
        actorSession: "peer-op@peer-rig@sparky",
        change: "handed off to next@scratch",
        summary: "Relayed handoff",
        rig: "scratch",
        targetKind: "qitem",
        target: "q-relayed",
        identityProvenance: "relay:v1",
      },
      {
        transitionId: 902,
        qitemId: "q-local",
        ts: "2026-12-06T10:02:00.000Z",
        actorSession: "local-op@scratch",
        change: "completed",
        summary: "Local completion",
        rig: "scratch",
        targetKind: "qitem",
        target: "q-local",
        identityProvenance: "transport:v1",
      },
    ];
    h = await startTuiHarness({
      cols: 160,
      rows: 60,
      daemonAnswers: {
        "GET /api/queue/recent-transitions": { status: 200, body: JSON.stringify(recentPayload) },
      },
    });
    await h.waitForScreen(PAST_STARTUP, SCREEN_MS, "the command line, past the Startup screen");
    // Drill into the local host from topology and open the RECENT tab.
    const healthRes = await fetch(`${h.daemon.baseUrl}/healthz`);
    const health = await healthRes.json() as { selfHostId?: string };
    const selfHostId = health.selfHostId?.trim();
    const hostName = selfHostId !== undefined && selfHostId.length > 0 ? selfHostId : "local";
    command(h, `host ${hostName}`);
    await h.waitForScreen(/^(?![\s\S]*Opening topology)[\s\S]*Relayed handoff/, SCREEN_MS, "the settled host view with Relayed handoff");
    command(h, "tab recent");
    const listScreen = cards(await h.waitForScreen(/\[\s*RECENT\s*\][\s\S]*Relayed handoff/, SCREEN_MS, "the RECENT tab with Relayed handoff"));
    expect(listScreen).toContain("peer-op@peer-rig@sparky (relayed, unverified)");
    expect(listScreen).toContain("local-op@scratch · completed");
    expect(listScreen).not.toContain("local-op@scratch (relayed");

    command(h, "recent 901");
    const detailScreen = cards(await h.waitForScreen(/Recent event #901/, SCREEN_MS, "Recent event #901 detail"));
    expect(detailScreen).toContain("actor: peer-op@peer-rig@sparky (relayed, unverified)");
    expect(detailScreen).toContain("provenance: relayed — asserted one hop away, not verified here");
  }, ROW_MS);
});
