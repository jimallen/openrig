// workspaces-ztzw: `rig queue transitions` surfaces relayed (relay:v1) actors as relayed and unverified on stderr
// while keeping stdout JSON unchanged and leaving local rows (transport:v1, seat-credential:v1, null) quiet.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProgram } from "../src/index.js";
import { ID, makeDeps, transition } from "./helpers/queue-read-compact-fixtures.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(() => Promise.resolve({ state: "running", healthy: true, pid: 1234, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433"),
  };
});

let logs: string[];
let errors: string[];

async function run(argv: string[], transitions: unknown, status = 200): Promise<{ stdout: string; stderr: string }> {
  logs = [];
  errors = [];
  const program = createProgram({
    queueDeps: makeDeps({ [`GET /api/queue/${ID}/transitions`]: { status, data: transitions } }),
  });
  program.exitOverride();
  await program.parseAsync(["node", "rig", "queue", ...argv]);
  return { stdout: logs.join("\n"), stderr: errors.join("\n") };
}

describe("workspaces-ztzw: rig queue transitions relayed provenance notice", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("OPENRIG_SESSION_NAME", "worker@r");
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "0");
    vi.spyOn(console, "log").mockImplementation((...a) => { logs.push(a.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...a) => { errors.push(a.join(" ")); });
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("plain and --json: marks a relay:v1 transition on stderr as relayed and unverified while keeping stdout JSON intact", async () => {
    const rows = [
      { ...transition(1, "pending", "created"), actorSession: "local-op@rig-a", identityProvenance: "transport:v1" },
      { ...transition(2, "handed-off", "relayed"), actorSession: "peer-op@peer-rig@sparky", identityProvenance: "relay:v1" },
    ];
    for (const argv of [["transitions", ID], ["transitions", ID, "--json"]]) {
      const { stdout, stderr } = await run(argv, rows);
      expect(JSON.parse(stdout)).toEqual(rows);
      expect(stderr).toContain("relayed, unverified");
      expect(stderr).toContain("asserted one hop away, not verified here");
      expect(stderr).toContain("peer-op@peer-rig@sparky");
      expect(stderr).not.toContain("local-op@rig-a");
    }
  });

  it("deduplicates repeated relayed actors in first-seen order and counts relayed transitions accurately", async () => {
    const rows = [
      { ...transition(1, "in-progress", "step 1"), actorSession: "alpha@peer@sparky", identityProvenance: "relay:v1" },
      { ...transition(2, "blocked", "step 2"), actorSession: "beta@peer@titan", identityProvenance: "relay:v1" },
      { ...transition(3, "done", "step 3"), actorSession: "alpha@peer@sparky", identityProvenance: "relay:v1" },
    ];
    const { stderr } = await run(["transitions", ID, "--json"], rows);
    expect(stderr).toContain("3 transitions");
    expect(stderr).toContain("alpha@peer@sparky, beta@peer@titan");
  });

  it("compact mode: emits the relayed notice alongside compact output when a shown row is relay:v1", async () => {
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "1");
    const rows = [
      { ...transition(1, "pending", "s1"), actorSession: "local-op@rig-a", identityProvenance: "transport:v1" },
      { ...transition(2, "in-progress", "s2"), actorSession: "local-op@rig-a", identityProvenance: "transport:v1" },
      { ...transition(3, "blocked", "s3"), actorSession: "local-op@rig-a", identityProvenance: "transport:v1" },
      { ...transition(4, "blocked", "s4"), actorSession: "local-op@rig-a", identityProvenance: "transport:v1" },
      { ...transition(5, "blocked", "s5"), actorSession: "local-op@rig-a", identityProvenance: "transport:v1" },
      { ...transition(6, "done", "s6"), actorSession: "peer-op@peer-rig@sparky", identityProvenance: "relay:v1" },
    ];
    const { stdout, stderr } = await run(["transitions", ID, "--json"], rows);
    const parsed = JSON.parse(stdout) as Array<{ transitionId: number }>;
    expect(parsed.at(-1)?.transitionId).toBe(6);
    expect(stderr).toContain("relayed, unverified");
    expect(stderr).toContain("peer-op@peer-rig@sparky");
  });

  it("local rows (transport:v1, seat-credential:v1, null, absent): emits no relayed notice at all", async () => {
    const rows = [
      { ...transition(1, "pending", "s1"), actorSession: "local-op@rig-a", identityProvenance: "transport:v1" },
      { ...transition(2, "in-progress", "s2"), actorSession: "cred-op@rig-a", identityProvenance: "seat-credential:v1" },
      { ...transition(3, "blocked", "s3"), actorSession: "legacy-op@rig-a", identityProvenance: null },
      { ...transition(4, "done", "s4"), actorSession: "old-op@rig-a" },
    ];
    for (const compact of ["0", "1"]) {
      vi.stubEnv("OPENRIG_OUTPUT_COMPACT", compact);
      const { stdout, stderr } = await run(["transitions", ID, "--json"], rows);
      expect(JSON.parse(stdout)).toEqual(rows);
      expect(stderr).toBe("");
    }
  });

  it("refusals (403, 500, and 307 guided redirect): emits no relayed notice even if the body carries a relay:v1 row", async () => {
    const relayedRow = {
      ...transition(1, "handed-off", "relayed"),
      actorSession: "peer-op@peer-rig@sparky",
      identityProvenance: "relay:v1",
    };
    const guidedArray = Object.assign([relayedRow], { what_to_do: "Use the peer daemon URL." });
    const cases: Array<{ status: number; body: unknown; expectedExit: number }> = [
      { status: 403, body: { ok: false, error: "unauthorized", what_to_do: "Authenticate first." }, expectedExit: 1 },
      { status: 403, body: [relayedRow], expectedExit: 1 },
      { status: 500, body: [relayedRow], expectedExit: 2 },
      { status: 307, body: { ok: false, error: "redirect", what_to_do: "Use the peer daemon URL." }, expectedExit: 1 },
      { status: 307, body: guidedArray, expectedExit: 1 },
    ];
    for (const compact of ["0", "1"]) {
      vi.stubEnv("OPENRIG_OUTPUT_COMPACT", compact);
      for (const { status, body, expectedExit } of cases) {
        process.exitCode = undefined;
        const { stderr } = await run(["transitions", ID, "--json"], body, status);
        expect(process.exitCode).toBe(expectedExit);
        expect(stderr).not.toContain("relayed, unverified");
        expect(stderr).not.toContain("peer-op@peer-rig@sparky");
      }
    }
  });
});
