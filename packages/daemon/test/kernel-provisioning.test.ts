// workspaces-egy6.9 (F011, HEX-003): the rules for provisioning the kernel rig are the domain's, in kernel-boot.ts, and both entries
// (the daemon's auto-boot and POST /api/startup/kernel) call them: how many kernel rigs stand, which spec a runtime's kernel is built
// from, and whether a seat matches its installed definition (seat-start-consent invariant 5).
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { kernelAlreadyManaged, kernelStandingOf, kernelVariantOfRuntime, matchKernelSeat } from "../src/domain/kernel-boot.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { must } from "./helpers/must.js";

const kernelDir = fileURLToPath(new URL("../specs/rigs/launch/kernel/", import.meta.url));
function definition(file: string) {
  return RigSpecSchema.normalize(RigSpecCodec.parse(readFileSync(kernelDir + file, "utf8")) as Record<string, unknown>);
}
function repoOf(live: { id: string; name: string }[]) {
  return {
    findUnarchivedRigsByName: vi.fn((name: string) => live.filter((rig) => rig.name === name).map((rig) => ({ id: mintRigId(rig.id) }))),
    // Anything that read the whole list instead would see this archived rig and count it: the standing must not.
    listRigs: () => [...live, { id: "archived-kernel", name: "kernel" }],
  };
}

describe("kernelStandingOf: how many live kernel rigs stand", () => {
  it("is absent with none, one with exactly one (its id), ambiguous with more", () => {
    expect(kernelStandingOf(repoOf([{ id: "r1", name: "other" }]))).toEqual({ kind: "absent" });
    expect(kernelStandingOf(repoOf([{ id: "k1", name: "kernel" }, { id: "r1", name: "other" }]))).toEqual({ kind: "one", rigId: "k1" });
    expect(kernelStandingOf(repoOf([{ id: "k1", name: "kernel" }, { id: "k2", name: "kernel" }]))).toEqual({ kind: "ambiguous", count: 2 });
  });
  it("asks the repository for unarchived rigs named exactly kernel, and reads nothing else", () => {
    const repo = repoOf([{ id: "k1", name: "kernel" }]);
    kernelStandingOf(repo);
    expect(repo.findUnarchivedRigsByName).toHaveBeenCalledTimes(1);
    expect(repo.findUnarchivedRigsByName).toHaveBeenCalledWith("kernel");
  });
  it("kernelAlreadyManaged is true for one and for several, false for none", () => {
    expect(kernelAlreadyManaged(repoOf([]))).toBe(false);
    expect(kernelAlreadyManaged(repoOf([{ id: "k1", name: "kernel" }]))).toBe(true);
    expect(kernelAlreadyManaged(repoOf([{ id: "k1", name: "kernel" }, { id: "k2", name: "kernel" }]))).toBe(true);
  });
});

describe("kernelVariantOfRuntime: the spec a runtime's kernel is built from", () => {
  it("is the codex-only spec for codex and the claude-only spec for every other runtime", () => {
    expect(kernelVariantOfRuntime("codex")).toBe("rig-codex-only.yaml");
    expect(kernelVariantOfRuntime("claude-code")).toBe("rig-claude-only.yaml");
    expect(kernelVariantOfRuntime("terminal")).toBe("rig-claude-only.yaml");
  });
});

describe("matchKernelSeat: a seat launches only when it matches its installed definition", () => {
  const dual = definition("rig.yaml");
  const seatsOfDual = dual.pods.flatMap((pod) => pod.members.map((member) => ({
    logicalId: `${pod.id}.${member.id}`, agentRef: member.agentRef, runtime: member.runtime ?? "" })));

  it("matches every seat of a rig.yaml-materialised kernel, against the definition its own runtime selects", () => {
    expect(seatsOfDual.map((seat) => seat.logicalId).sort()).toEqual(["advisor.lead", "operator.agent", "operator.human", "queue.worker"]);
    for (const seat of seatsOfDual) {
      const found = matchKernelSeat(seat, definition(kernelVariantOfRuntime(seat.runtime)).pods);
      expect(found, seat.logicalId).not.toBeNull();
      expect(`${must(found).pod.id}.${must(found).member.id}`).toBe(seat.logicalId);
    }
  });
  const codex = definition("rig-codex-only.yaml").pods;
  const agent = must(seatsOfDual.find((seat) => seat.logicalId === "operator.agent"));
  it("refuses a seat whose agent differs from the definition's", () => {
    expect(matchKernelSeat({ ...agent, agentRef: "local:agents/operator/other" }, codex)).toBeNull();
  });
  it("refuses a seat whose runtime differs from the definition's", () => {
    expect(matchKernelSeat({ ...agent, runtime: "claude-code" }, codex)).toBeNull();
  });
  it("refuses a seat the definition does not declare: unknown member, unknown pod, no pod part", () => {
    expect(matchKernelSeat({ ...agent, logicalId: "operator.ghost" }, codex)).toBeNull();
    expect(matchKernelSeat({ ...agent, logicalId: "ghost.agent" }, codex)).toBeNull();
    expect(matchKernelSeat({ ...agent, logicalId: "agent" }, codex)).toBeNull();
  });
  it("a member id that is a dotted suffix of another's names its own seat only (a seat is matched by its qualified id, not by how it ends)", () => {
    // Member `b` comes first, so a test that accepted any member whose id ends the seat's logical id would pick it for the seat of `a.b`.
    const pods = [{ id: "p", members: [{ id: "b", agentRef: "local:agents/one", runtime: "codex" }, { id: "a.b", agentRef: "local:agents/two", runtime: "codex" }] }];
    const seat = { logicalId: "p.a.b", agentRef: "local:agents/two", runtime: "codex" };
    expect(matchKernelSeat(seat, pods)?.member.id).toBe("a.b");
    expect(matchKernelSeat({ ...seat, logicalId: "p.b", agentRef: "local:agents/one" }, pods)?.member.id).toBe("b");
  });
});
