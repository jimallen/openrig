import { admitAnyTask, TEST_SEAT_TASK_ID } from "./helpers/admit-any-task.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";

describe("single topology-creation ingress (OPR.0.5.8.9)", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;

  beforeEach(() => {
    db = createFullTestDb();
    setup = createTestApp(db);
  });

  afterEach(() => db.close());

  const terminalMember = (id: string) => ({
    id,
    runtime: "terminal",
    agent_ref: "builtin:terminal",
    profile: "none",
    cwd: "/tmp",
  });

  it("routes pod expansion and ordinary member growth through the same materialize and launch effects", async () => {
    const rig = setup.rigRepo.createRig("shared-ingress");
    const materialize = vi.spyOn(setup.podInstantiator, "materializeValidatedSpec");
    const launch = vi.spyOn(setup.podInstantiator, "launchValidatedSpec");

    const expanded = await setup.rigExpansionService.expand({ task: TEST_SEAT_TASK_ID,
      rigId: rig.id,
      pod: {
        id: "dev",
        label: "Development",
        members: [{
          id: "one",
          runtime: "terminal",
          agentRef: "builtin:terminal",
          profile: "none",
          cwd: "/tmp",
        }],
        edges: [],
      },
    });
    expect(expanded.ok).toBe(true);

    const added = await setup.podInstantiator.addMemberToPod(
      rig.id,
      "dev",
      terminalMember("two"),
      ".", { admit: admitAnyTask },
    );
    expect(added.ok).toBe(true);

    expect(materialize).toHaveBeenCalledTimes(2);
    expect(materialize.mock.calls.map((call) => call[3]?.existingPodNamespace ?? null))
      .toEqual([null, "dev"]);
    expect(launch).toHaveBeenCalledTimes(2);
    expect(launch.mock.calls.map((call) => call[0].pods[0]?.members[0]?.id))
      .toEqual(["one", "two"]);
  });

  it("keeps a member cwd override identical in durable state and the runtime launch binding", async () => {
    const OVERRIDE_CWD = existingRigRoot("cwd-override"); // must exist on every platform (OF-63); /private/tmp is macOS only
    const rig = setup.rigRepo.createRig("cwd-override");
    const expanded = await setup.rigExpansionService.expand({ task: TEST_SEAT_TASK_ID,
      rigId: rig.id,
      pod: {
        id: "dev",
        label: "Development",
        members: [{
          id: "existing",
          runtime: "terminal",
          agentRef: "builtin:terminal",
          profile: "none",
          cwd: "/tmp",
        }],
        edges: [],
      },
    });
    expect(expanded.ok).toBe(true);
    const startNode = vi.spyOn(setup.startupOrchestrator, "startNode");

    const added = await setup.podInstantiator.addMemberToPod(
      rig.id,
      "dev",
      { ...terminalMember("worker"), cwd: "." },
      "/",
      { admit: admitAnyTask, cwdOverride: OVERRIDE_CWD },
    );

    expect(added.ok).toBe(true);
    expect(setup.rigRepo.getRig(rig.id)?.nodes.find((node) => node.logicalId === "dev.worker")?.cwd)
      .toBe(OVERRIDE_CWD);
    expect(startNode).toHaveBeenCalledTimes(1);
    expect(startNode.mock.calls[0]?.[0].binding.cwd).toBe(OVERRIDE_CWD);
  });

  it("keeps one construction call site for each topology-creation effect", () => {
    const source = readFileSync(
      resolve(import.meta.dirname, "../src/domain/rigspec-instantiator.ts"),
      "utf8",
    );
    const census = {
      materializeTopology: [...source.matchAll(/\bthis\.deps\.materialization\.materializeTopology\(/g)].length,
      launchBinding: [...source.matchAll(/\bthis\.launchBinding\(/g)].length,
    };
    const addMemberBody = source.slice(
      source.indexOf("  async addMemberToPod("),
      source.indexOf("  async instantiate(", source.indexOf("  async addMemberToPod(")),
    );

    expect(census).toEqual({ materializeTopology: 1, launchBinding: 1 });
    expect(addMemberBody).toContain("this.materializeValidatedSpec(");
    expect(addMemberBody).toContain("this.launchValidatedSpec(");
    expect(addMemberBody).not.toContain("this.createMemberNode(");
    expect(addMemberBody).not.toContain("this.launchBinding(");
    expect(addMemberBody).not.toContain("this.db.transaction(");
  });
});
