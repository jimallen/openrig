// workspaces-qtwx: the rig summary's hasLiveAgents is the Explorer's presence mark. `null` ("?") means the daemon cannot tell, not
// that a session ended badly. A rig whose agent seats all ended (failed, detached, superseded, exited, stopped, or never started)
// has no live agent, and says so (false). `true` needs a running or idle agent; `null` is left for a session whose state the
// daemon does not know: `unknown` (the row's default until a launch reports) or a status it does not recognise.
import { beforeEach, describe, expect, it } from "vitest";
import type { Hono } from "hono";
import type Database from "better-sqlite3";
import type { RigRepository } from "../src/domain/rig-repository.js";
import type { SessionRegistry } from "../src/domain/session-registry.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import type { StartupStatus } from "../src/domain/startup-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { instantOf } from "../src/domain/time-values.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
let db: Database.Database;
let app: Hono;
let repo: RigRepository;
let sessions: SessionRegistry;

beforeEach(() => {
  db = createFullTestDb();
  const setup = createTestApp(db);
  app = setup.app;
  repo = setup.rigRepo;
  sessions = setup.sessionRegistry;
});

/** A rig with one agent seat per entry: its latest session's status (null: no session) and, optionally, startup status. */
function rigOf(name: string, seats: { status: string | null; startup?: StartupStatus }[]) {
  const rig = repo.createRig(name);
  seats.forEach(({ status, startup }, i) => {
    const node = repo.addNode(rig.id, mintLogicalId(`dev.w${String(i)}`), { runtime: "codex" });
    if (status === null) return;
    const session = sessions.registerSession(node.id, mintSessionName(`dev-w${String(i)}@${name}`));
    forceSessionStatus(sessions, session.id, status);
    if (startup) forceStartupStatus(sessions, session.id, startup);
  });
  return rig;
}

async function presence(): Promise<Map<string, unknown>> {
  const res = await app.request("/api/rigs/summary");
  expect(res.status).toBe(200);
  const rows = (await res.json()) as { name: string; hasLiveAgents: unknown }[];
  return new Map(rows.map((r) => [r.name, r.hasLiveAgents]));
}

describe("workspaces-qtwx: a rig's agent presence by its seats' session status", () => {
  // bead table: session status / startup status, one agent seat per rig.
  const ROWS: [string, string | null, StartupStatus | undefined, boolean | null][] = [
    ["running", "running", "ready", true],
    ["running-attention", "running", "attention_required", true],
    ["idle", "idle", undefined, true],
    ["detached", "detached", "ready", false],
    ["failed", "failed", "attention_required", false],
    ["superseded", "superseded", undefined, false],
    ["exited", "exited", "ready", false],
    ["stopped", "stopped", "ready", false],
    ["no-session", null, undefined, false],
    ["unknown", "unknown", "pending", null],
    ["unrecognised", "half-awake", undefined, null],
  ];
  for (const [name, status, startup, expected] of ROWS) {
    it(`${status ?? "no session"}${startup ? ` / ${startup}` : ""} -> ${String(expected)}`, async () => {
      rigOf(name, [{ status, ...(startup ? { startup } : {}) }]);
      expect((await presence()).get(name)).toBe(expected);
    });
  }

  it("a rig of failed launches and detached seats has no live agent (false), not an unknown one", async () => {
    rigOf("all-ended", [{ status: "failed", startup: "attention_required" }, { status: "detached" }, { status: "exited" }]);
    expect((await presence()).get("all-ended")).toBe(false);
  });

  it("one seat the daemon cannot read keeps an otherwise ended rig unknown; one live seat makes any rig live", async () => {
    rigOf("ended-and-unknown", [{ status: "failed" }, { status: "unknown" }]);
    rigOf("ended-and-live", [{ status: "failed" }, { status: "detached" }, { status: "running" }]);
    const p = await presence();
    expect(p.get("ended-and-unknown")).toBeNull();
    expect(p.get("ended-and-live")).toBe(true);
  });

  it("a running row whose terminal is confirmed missing reads detached in the inventory, so not live", async () => {
    const rig = repo.createRig("missing-terminal");
    const node = repo.addNode(rig.id, mintLogicalId("dev.w0"), { runtime: "codex" });
    const session = sessions.registerSession(node.id, mintSessionName("dev-w0@missing-terminal"));
    forceSessionStatus(sessions, session.id, "running");
    seedSeatBinding(sessions, node.id, { tmuxSession: session.sessionName, tmuxPane: "%1", attachmentType: "tmux" });
    new SeededSeatIdentityStore(db).upsert({
      nodeId: node.id, sessionName: session.sessionName, verdict: "pane_missing", evidenceSource: "tmux_session", reason: "session_missing",
      evidence: { registeredPane: "%1", observedPid: null, observedCommand: null, matchedLayer: null },
      observedAt: instantOf(new Date(Date.now() + 1)),
    });
    expect((await presence()).get("missing-terminal")).toBe(false);
  });

  it("control: an infrastructure seat (a terminal) is no agent, live or not", async () => {
    const rig = repo.createRig("terminal-only");
    const node = repo.addNode(rig.id, mintLogicalId("infra.shell"), { runtime: "terminal" });
    forceSessionStatus(sessions, sessions.registerSession(node.id, mintSessionName("infra-shell@terminal-only")).id, "running");
    expect((await presence()).get("terminal-only")).toBe(false);
  });
});
