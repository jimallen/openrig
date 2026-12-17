import { instantOf } from "../../daemon/src/domain/time-values.js";
// workspaces-k3qe (verify-qa3 review, CoS ruling): the path for a running seat whose pane does not match its identity, with no
// hand-written verdict and no hand-written seat body. The REAL producer (SeatIdentityReconciler.reconcileAll) reads a fake tmux
// whose seat pane runs a shell where claude-code was launched; the mismatch comes from its pane-command classification
// (classifyPaneRuntimeMatch: a bare shell where an agent runtime is expected). The REAL daemon routes (an in-memory app) serve
// the seat on its node and graph routes; the TUI's real hydrate path reads those bodies and renders the table, the graph and
// the seat detail. Hand-written: the rig list (/api/rigs/summary) and the other reads hydrate makes, which carry no seat state. A live hc seat cannot produce this verdict (its identity
// is re-verified within seconds and every mismatch producer reads tmux panes), so this is the producer-to-screen row.
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TmuxAdapter } from "../../daemon/src/adapters/tmux.js";
import { SqlitePodRepository } from "../../daemon/src/adapters/sqlite-pod-repository.js";
import { SeatIdentityReconciler } from "../../daemon/src/domain/seat-identity-reconciler.js";
import { SqliteSeatIdentityRunningSeats } from "../../daemon/src/adapters/sqlite-seat-identity-reconciler.js";
import { SqliteSeatWriter } from "../../daemon/src/adapters/sqlite-seat-writer.js";
import { SessionRegistry } from "../../daemon/src/domain/session-registry.js";
import { SqliteSessionRecords } from "../../daemon/src/adapters/sqlite-session-records.js";
import { createFullTestDb, createTestApp } from "../../daemon/test/helpers/test-app.js";
import { DaemonClient } from "../src/daemon-client.js";
import { hydrateSnapshot } from "../src/hydrate.js";
import { renderScreen } from "../src/render.js";
import { createViewState } from "../src/state.js";
import { stripAnsi } from "../src/theme.js";
import type { ViewState } from "../src/types.js";
import { logicalId as mintLogicalId } from "../../daemon/src/domain/logical-id.js";
import { forceSessionStatus } from "../../daemon/test/helpers/force-session-status.js";
import { seedSeatBinding } from "../../daemon/test/helpers/test-seat-binding.js";
import { sessionName as mintSessionName } from "../../daemon/src/domain/session-name.js";

const SESSION = "dev-odd@k3qe-rig";
const dbs: Database.Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

async function produced(paneCommand: string) {
  const db = createFullTestDb(); dbs.push(db);
  const { app, rigRepo, sessionRegistry } = createTestApp(db);
  const rig = rigRepo.createRig("k3qe-rig");
  const pod = new SqlitePodRepository(db).createPod(rig.id, "dev", "dev");
  const node = rigRepo.addNode(rig.id, mintLogicalId("dev.odd"), { runtime: "claude-code", podId: pod.id });
  const session = sessionRegistry.registerSession(node.id, mintSessionName(SESSION));
  forceSessionStatus(sessionRegistry, session.id, "running");
  db.prepare("UPDATE sessions SET startup_status = 'ready' WHERE id = ?").run(session.id);
  seedSeatBinding(sessionRegistry, node.id, { tmuxSession: SESSION, tmuxPane: "%1", attachmentType: "tmux" });

  // the real producer, over a tmux whose seat pane runs `paneCommand`. The pane-command classification decides the verdict;
  // the process lister is passed but not called on this path (measured: a counting lister recorded 0 calls).
  const tmux: Pick<TmuxAdapter, "listSessions" | "getPanePid" | "getPaneCommand"> = {
    listSessions: vi.fn(() => Promise.resolve([{ name: SESSION, windows: 1, attached: false }] as Awaited<ReturnType<TmuxAdapter["listSessions"]>>)),
    getPanePid: vi.fn(() => Promise.resolve(4242)),
    getPaneCommand: vi.fn(() => Promise.resolve(paneCommand)),
  };
  await new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, host: { hostKind: () => "tmux" }, listProcesses: () => Promise.resolve([]), clock: { now: () => instantOf(new Date(Date.now() + 1)) } }).reconcileAll();

  const route = (u: URL): Promise<Response> | Response => {
    // hand-written: the rig list (the TUI reads the seat itself from the real node and graph routes below)
    if (u.pathname === "/api/rigs/summary") return Response.json([{ id: rig.id, name: rig.name, lifecycleState: "attention_required" }]);
    if (u.pathname.startsWith(`/api/rigs/${rig.id}/`)) return app.request(`${u.pathname}${u.search}`);
    if (u.pathname === "/healthz") return Response.json({ selfHostId: "fixture" });
    if (u.pathname === "/api/queue/list" || u.pathname === "/api/queue/recent-transitions" || u.pathname === "/api/specs/library") return Response.json([]);
    if (u.pathname === "/api/queue/human-updates") return Response.json({ items: [], limit: 20, truncated: false });
    if (u.pathname === "/api/health") return Response.json({ schema: "openrig.health-list/v0alpha1", total: 0, limit: 200, records: [], truncated: false, evaluatedAt: null });
    return new Response("{}", { status: 404 });
  };
  const fetchImpl: typeof fetch = (input) => Promise.resolve(route(new URL(input instanceof Request ? input.url : input.toString())));
  const client = new DaemonClient({ baseUrl: "http://fixture", fetchImpl });
  const firstNode = ((await (await app.request(`/api/rigs/${rig.id}/nodes`)).json()) as Record<string, unknown>[])[0];
  if (!firstNode) throw new Error("expected served node from /api/rigs/:id/nodes");
  const served: Record<string, unknown> & Partial<Record<"identityVerdict" | "sessionStatus" | "startupStatus" | "storedStartupStatus", unknown>> = firstNode;

  async function screen(viewTab: "table" | "graph" | "detail"): Promise<string[]> {
    const drill: ViewState["drill"] = [{ kind: "host", name: "fixture" }, { kind: "rig", name: rig.name },
      ...(viewTab === "detail" ? [{ kind: "pod", name: "dev" }, { kind: "agent", name: "dev.odd" }] as const : [])];
    const context = { section: "topology", viewTab: viewTab === "detail" ? "table" : viewTab, drill } as ViewState;
    const snap = await hydrateSnapshot(client, undefined, null, null, rig.name, context);
    const state = { ...createViewState({ instanceId: "fixture", getSnapshot: () => snap }).get(), ...context };
    return renderScreen(state, snap, { cols: 140, rows: 60 }).lines.map(stripAnsi);
  }
  return { served, screen };
}

const pane = (lines: string[]) => lines.map((l) => l.split("┃").at(-1) ?? "");
const seatRow = (lines: string[]) => pane(lines).find((l) => /\bodd\b/.test(l) && !l.includes('agent dev.odd')) ?? "";
const card = (lines: string[]) => lines.find((l) => /[│┃] [●·◐○✕] odd\b/.test(l))?.match(/([●·◐○✕]) odd\b/)?.[1] ?? null;

describe("a running seat whose pane runs another process: producer -> routes -> screen (workspaces-k3qe)", () => {
  it("the real reconciler records a mismatch; the table, the graph and the detail read ◐ needs you, never a blocked launch", async () => {
    const { served, screen } = await produced("bash");
    expect({ verdict: (served.identityVerdict as { verdict?: string } | null)?.verdict, sessionStatus: served.sessionStatus,
      startupStatus: served.startupStatus, storedStartupStatus: served.storedStartupStatus },
    "precondition: the producer's verdict, served with the identity down-rank and the recorded startup status")
      .toEqual({ verdict: "mismatch", sessionStatus: "running", startupStatus: "attention_required", storedStartupStatus: "ready" });

    const table = await screen("table");
    expect(seatRow(table), table.join("\n")).toMatch(/◐ odd\b.*needs you/);
    expect(seatRow(table)).not.toMatch(/✕|blocked/);
    const graph = await screen("graph");
    expect(card(graph), graph.join("\n")).toBe("◐");
    const detail = pane(await screen("detail"));
    expect(detail.join("\n")).toContain("agent dev.odd · ◐ needs you");
    expect(detail.join("\n")).not.toContain("LAUNCH");
  });

  it("control: the same seat with its runtime in the pane is verified and reads as a running seat, not ◐", async () => {
    const { served, screen } = await produced("claude");
    expect((served.identityVerdict as { verdict?: string } | null)?.verdict).not.toBe("mismatch");
    expect(seatRow(await screen("table"))).not.toMatch(/◐|✕|needs you|blocked/);
  });
});
