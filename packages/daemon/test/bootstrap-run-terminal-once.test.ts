// workspaces-43k2.43 (F304, DDD-007): a bootstrap run publishes exactly one terminal event, and its committed status is that event's.
// A failure in the route's own work after the run has committed (here the seat-inventory read that builds the attach command) is a
// failed request, never a failed run: the run must not be rewritten to `failed`, and `bootstrap.failed` must not be published for it.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { must } from "./helpers/must.js";

interface UpFailureBody {
  runId?: string;
  status?: string;
  error?: string;
}

const TERMINAL = ["bootstrap.completed", "bootstrap.partial", "bootstrap.failed"];

function bootstrapEventTypes(db: Database.Database, runId: string): string[] {
  const rows = db
    .prepare("SELECT type, payload FROM events WHERE type LIKE 'bootstrap.%' ORDER BY seq")
    .all() as { type: string; payload: string }[];
  return rows.filter((row) => (JSON.parse(row.payload) as { runId?: string }).runId === runId).map((row) => row.type);
}

describe("bootstrap run: one terminal event per run (workspaces-43k2.43, F304)", () => {
  let specDir: string;
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;

  beforeEach(() => {
    specDir = fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-run-once-"));
    const agentDir = path.join(specDir, "agents", "impl");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "agent.yaml"),
      `name: impl\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []\n`,
    );
    db = createFullTestDb();
    setup = createTestApp(db, {
      upRouterFsOps: {
        exists: (p: string) => fs.existsSync(p),
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        readHead: (p: string, n: number) => {
          const buf = Buffer.alloc(n);
          const fd = fs.openSync(p, "r");
          try { fs.readSync(fd, buf, 0, n, 0); } finally { fs.closeSync(fd); }
          return buf;
        },
      },
      podInstantiatorFsOps: {
        exists: (p: string) => fs.existsSync(p),
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(specDir, { recursive: true, force: true });
  });

  it("a throw after the run committed its outcome leaves the run at that outcome and publishes no bootstrap.failed", async () => {
    const specPath = path.join(specDir, "terminal-once.yaml");
    fs.writeFileSync(specPath, `version: "0.2"
name: terminal-once
pods:
  - id: dev
    label: Development
    members:
      - id: impl
        agent_ref: local:agents/impl
        profile: default
        runtime: claude-code
        cwd: .
    edges: []
edges: []
`, "utf-8");
    // The route's post-outcome read: it runs only after the orchestrator has returned completed or partial.
    const ofRig = vi.spyOn(setup.seatInventory, "ofRig").mockImplementation(() => {
      throw new Error("inventory read failed after the run committed");
    });

    const res = await setup.app.request("/api/up", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: specPath }),
    });
    const body = (await res.json()) as UpFailureBody;

    // Positive control: the trigger fired, so the outcome branch was reached and the request failed after it.
    expect(ofRig, JSON.stringify(body)).toHaveBeenCalled();
    expect(res.status).toBe(500);
    const runId = body.runId;
    expect(runId, JSON.stringify(body)).toBeTypeOf("string");

    const events = bootstrapEventTypes(db, must(runId));
    const terminal = events.filter((type) => TERMINAL.includes(type));
    // Exactly one terminal fact, and it is the outcome the run reached, not a failure.
    expect(terminal, events.join(",")).toHaveLength(1);
    expect(["bootstrap.completed", "bootstrap.partial"]).toContain(terminal[0]);
    expect(events).not.toContain("bootstrap.failed");
    // The committed status agrees with the published fact.
    const run = setup.bootstrapRepo.getRun(must(runId));
    expect(run?.status).toBe(must(terminal[0]).slice("bootstrap.".length));
  });

  // workspaces-39r49 L609 (M12): if bootstrap throws before settling the run, routes/up.ts catch must still fail the run.
  it("a throw before the run settles leaves the run failed through the up route catch", async () => {
    const specPath = path.join(specDir, "unsettled-throw.yaml");
    fs.writeFileSync(specPath, `version: "0.2"
name: unsettled-throw
pods:
  - id: dev
    label: Development
    members:
      - id: impl
        agent_ref: local:agents/impl
        profile: default
        runtime: claude-code
        cwd: .
    edges: []
edges: []
`, "utf-8");
    vi.spyOn(setup.bootstrapOrchestrator, "bootstrap").mockRejectedValueOnce(new Error("unsettled bootstrap crash"));

    const res = await setup.app.request("/api/up", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: specPath }),
    });
    const body = (await res.json()) as UpFailureBody;

    expect(res.status).toBe(500);
    expect(body.runId, JSON.stringify(body)).toBeTypeOf("string");
    expect(setup.bootstrapRepo.getRun(must(body.runId))?.status).toBe("failed");
    expect(bootstrapEventTypes(db, must(body.runId))).toContain("bootstrap.failed");
  });
});
