import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { qualifyLogicalId } from "../src/domain/logical-id.js";
import type { RigId } from "../src/domain/rig-id.js";
import { resolveSeatName, type SeatNameCandidate } from "../src/domain/seat-name-resolution.js";
import { sessionName } from "../src/domain/session-name.js";
import { createDaemon } from "../src/startup.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// Simulate a future change in the resolver's legacy-name derivation without changing stored seat identities.
vi.mock("../src/domain/logical-id.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/domain/logical-id.js")>();
  return { ...actual, logicalId: (id: string) => actual.logicalId(id === "alpha.probe" ? "alpha.future" : id) };
});
vi.mock("../src/adapters/host-process-cwds.js", () => ({ hostProcessCwds: () => () => Promise.resolve({ ok: true, cwds: [] }) }));

describe("workspaces-pmud: worktree owner inventory retains every plausible seat name", () => {
  let daemon: Awaited<ReturnType<typeof createDaemon>>;
  let future: SeatNameCandidate;
  let boundCandidate: SeatNameCandidate;
  let collision: SeatNameCandidate[];
  let archivedNode: string;
  let repo: string;
  let tree: string;
  let rigId: RigId;

  beforeAll(async () => {
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pmud-private-")));
    const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.hooksPath=/dev/null", ...args], {
      cwd, encoding: "utf8", env: { ...hermeticGitEnv(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    }).trim();
    git(repo, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(repo, "seed"), "private fixture\n");
    git(repo, "add", "seed");
    git(repo, "commit", "-q", "-m", "seed");
    tree = path.join(repo, ".rig-worktrees", "future-owner");
    git(repo, "worktree", "add", "-q", "--detach", tree);
    fs.writeFileSync(path.join(git(tree, "rev-parse", "--path-format=absolute", "--git-dir"), "openrig-owner"), "session=r00-pmud-private-alpha_future\n");
    daemon = await createDaemon({ dbPath: ":memory:" });
    const rig = daemon.deps.rigRepo.createRig("pmud-private");
    rigId = rig.id;
    const probe = daemon.deps.rigRepo.addNode(rig.id, qualifyLogicalId("alpha", "probe"), { cwd: repo });
    const live = daemon.deps.sessionRegistry.registerSession(probe.id, sessionName("probe@pmud-private"));
    forceSessionStatus(daemon.deps.sessionRegistry, live.id, "running");
    const first = daemon.deps.rigRepo.addNode(rig.id, qualifyLogicalId("a", "b.c"));
    const second = daemon.deps.rigRepo.addNode(rig.id, qualifyLogicalId("a-b", "c"));
    daemon.deps.rigRepo.addNode(rig.id, qualifyLogicalId("solo", "p.q"));
    const bound = daemon.deps.rigRepo.addNode(rig.id, qualifyLogicalId("bound", "seat"));
    const recorded = daemon.deps.rigRepo.addNode(rig.id, qualifyLogicalId("recorded", "seat"));
    daemon.deps.sessionRegistry.registerSession(bound.id, sessionName("old-bound@pmud-private"));
    seedSeatBinding(daemon.deps.sessionRegistry, bound.id, { tmuxSession: "claimed@pmud-private" });
    daemon.deps.sessionRegistry.registerSession(recorded.id, sessionName("history@pmud-private"));
    const old = daemon.deps.rigRepo.createRig("pmud-archived");
    archivedNode = daemon.deps.rigRepo.addNode(old.id, qualifyLogicalId("archived", "seat")).id;
    expect(daemon.deps.rigRepo.archiveRig(old.id)).toBe(true);
    const candidate = (nodeId: SeatNameCandidate["nodeId"], logicalId: string): SeatNameCandidate => ({
      nodeId, logicalId, rigName: "pmud-private", archived: false, bound: null, recordedNames: [],
    });
    future = candidate(probe.id, "alpha.probe");
    boundCandidate = { ...candidate(bound.id, "bound.seat"), bound: "claimed@pmud-private", recordedNames: ["old-bound@pmud-private"] };
    collision = [candidate(first.id, "a.b.c"), candidate(second.id, "a-b.c")];
  }, 60_000);

  afterAll(() => {
    daemon.contextMonitor.stop();
    daemon.eventLoopMonitor.stop();
    daemon.deps.seatActivityService?.stop();
    daemon.db.close();
    vi.unstubAllEnvs();
    fs.rmSync(repo, { recursive: true, force: true });
  });

  const inventory = async (): Promise<{ sessions: string[]; nodeIds: string[] }> => {
    const response = await daemon.app.request("/api/worktree/seat-inventory");
    expect(response.status).toBe(200);
    return await response.json() as { sessions: string[]; nodeIds: string[] };
  };

  it.each([
    ["first-dot", "solo-p.q@pmud-private"],
    ["all-dot", "solo-p-q@pmud-private"],
    ["legacy", "r00-pmud-private-solo_p_q"],
    ["binding", "claimed@pmud-private"],
    ["recorded session", "history@pmud-private"],
    ["archived owner", "archived-seat@pmud-archived"],
  ])("retains the %s name in the owner inventory", async (_kind, name) => {
    expect((await inventory()).sessions).toContain(name);
  });

  it("retains an alias that remains ambiguous between existing owners", async () => {
    expect(resolveSeatName("a-b-c@pmud-private", collision)).toEqual({ kind: "ambiguous", nodeIds: collision.map((seat) => seat.nodeId).sort() });
    const seats = await inventory();
    expect(seats.sessions).toContain("a-b-c@pmud-private");
    expect(seats.nodeIds).toEqual(expect.arrayContaining(collision.map((seat) => seat.nodeId)));
    expect(seats.nodeIds).toContain(archivedNode);
  });

  it("retains a bound owner's derived names even though resolution rejects them", async () => {
    const names = ["bound-seat@pmud-private", "r00-pmud-private-bound_seat"];
    const seats = await inventory();
    for (const name of names) {
      expect(resolveSeatName(name, [boundCandidate])).toEqual({ kind: "none" });
      expect(seats.sessions).toContain(name);
    }
  });

  it("retains a bound owner's recorded name even though resolution rejects it", async () => {
    const name = "old-bound@pmud-private";
    expect(resolveSeatName(name, [boundCandidate])).toEqual({ kind: "none" });
    expect((await inventory()).sessions).toContain(name);
  });

  it("retains a future resolver-derived name in the owner inventory", async () => {
    const alias = "r00-pmud-private-alpha_future";
    expect(resolveSeatName(alias, [future])).toEqual({ kind: "unique", nodeId: future.nodeId });
    expect((await inventory()).sessions).toContain(alias);
  });

  it("reports a live owner using a future resolver-derived name as LIVE", async () => {
    const report = await must(daemon.deps.worktreeSweep).report({ rigId, rigName: "pmud-private", seatCwds: [repo] });
    const row = report.repos.flatMap((entry) => entry.rows).find((entry) => entry.path === tree);
    expect(row?.cls).toBe("LIVE");
    expect(fs.existsSync(tree)).toBe(true);
  });
});
