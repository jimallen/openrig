import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AgentImageError,
  buildForkMemberFragment,
  SeatForkService,
  type ForkAddMemberRequest,
  type ForkImageLibrary,
  type ForkSnapshotCapturer,
  type SeatForkDeps,
} from "../src/domain/agent-images/ports.js";
import type { ForkSources, ForkSourceShape } from "../src/domain/agent-images/fork-sources.js";
import type { PendingImageInstall } from "../src/domain/agent-images/agent-image-library-service.js";
import type { AddMemberResult } from "../src/domain/rigspec-instantiator.js";
import { rigId } from "../src/domain/rig-id.js";
import { qualifyLogicalId } from "../src/domain/logical-id.js";
import { deriveCanonicalSessionName } from "../src/domain/session-name.js";
import { type SeatAdmission, type TaskRef } from "../src/domain/seat-tasks/ports.js";
import { taskRef } from "../src/domain/seat-tasks/seat-tasks.js";

const RIG_ID = rigId("rig-alpha");

const SOURCE_SHAPE: ForkSourceShape = {
  runtime: "claude-code",
  agentRef: "build-impl",
  profile: "default",
  cwd: "/tmp/work",
  codexConfigProfile: null,
  permissionPolicy: "strict",
  model: "claude-opus-4-6",
  role: "builder",
  restorePolicy: "fresh",
  label: "lead",
};

function mustTaskRef(id: string): TaskRef {
  const ref = taskRef(id);
  if (ref === null) throw new Error(`invalid test task ref: ${id}`);
  return ref;
}

function makeAdmission(openTasks: readonly string[]): SeatAdmission {
  const refs = openTasks.map(mustTaskRef);
  return {
    tracker: () => ({
      source: "test-tracker",
      tasksRepresenting: () => Promise.resolve({ kind: "known", tasks: refs }),
    }),
  };
}

function makeAddResult(status: "launched" | "failed", error?: string): AddMemberResult {
  return {
    podId: "pod-1",
    podNamespace: "build",
    node: {
      nodeId: "node-2",
      logicalId: qualifyLogicalId("build", "impl2"),
      sessionName: deriveCanonicalSessionName("build", "impl2", "alpha"),
      status,
      ...(error !== undefined ? { error } : {}),
    },
    edges: [],
  };
}

function makeDeps(overrides: Partial<SeatForkDeps> = {}): {
  deps: SeatForkDeps;
  calls: {
    addRequests: ForkAddMemberRequest[];
    pinned: PendingImageInstall[];
    committed: PendingImageInstall[];
    unpinned: PendingImageInstall[];
    discarded: PendingImageInstall[];
  };
} {
  const addRequests: ForkAddMemberRequest[] = [];
  const pinned: PendingImageInstall[] = [];
  const committed: PendingImageInstall[] = [];
  const unpinned: PendingImageInstall[] = [];
  const discarded: PendingImageInstall[] = [];
  const calls = { addRequests, pinned, committed, unpinned, discarded };
  const forkSources: ForkSources = {
    source: (name) => (name === "build-impl@alpha" ? SOURCE_SHAPE : null),
    resumeToken: (name) =>
      name === "build-impl@alpha"
        ? { ok: true, result: { runtime: "claude-code", nativeId: "native-tok-1", nodeCwd: "/tmp/work" } }
        : { ok: false, failure: { code: "session_not_found", message: "missing" } },
  };
  const receipt: PendingImageInstall = { imagePath: "/tmp/images/fork-impl2-1" };
  const snapshotCapturer: ForkSnapshotCapturer = {
    targetRoot: "/tmp/images",
    captureForFork: ({ name, version }) => ({
      imageId: `agent-image:${name}:${version ?? "1"}`,
      imagePath: receipt.imagePath,
      installReceipt: receipt,
      manifest: {
        name,
        version: version ?? "1",
        runtime: "claude-code",
        sourceSeat: "build-impl@alpha",
        sourceSessionId: "native-tok-1",
        sourceResumeToken: "native-tok-1",
        createdAt: "2026-12-18T00:00:00Z",
        files: [],
        lineage: [],
      },
    }),
  };
  const agentImageLibrary: ForkImageLibrary = {
    assertCaptureUnambiguous: () => undefined,
    pinPending: (r) => { calls.pinned.push(r); },
    commitPending: (r) => { calls.committed.push(r); },
    unpinPending: (r) => { calls.unpinned.push(r); },
    discardPending: (r) => { calls.discarded.push(r); },
  };
  const deps: SeatForkDeps = {
    forkSources,
    validateTaskRef: taskRef,
    targetRig: () => ({ name: "alpha", seats: new Set(["build.impl"]) }),
    seatAdmission: makeAdmission(["task-1"]),
    snapshotCapturer,
    agentImageLibrary,
    addMember: (req) => {
      calls.addRequests.push(req);
      return Promise.resolve({ supported: true, outcome: { ok: true, result: makeAddResult("launched") } });
    },
    ...overrides,
  };
  return { deps, calls };
}

describe("SeatForkService (pure domain, F229)", () => {
  it("inherits all node-carried launch attributes in buildForkMemberFragment", () => {
    const fragment = buildForkMemberFragment("impl2", SOURCE_SHAPE, {
      mode: "fork",
      ref: { kind: "native_id", value: "tok-1" },
    });
    expect(fragment).toEqual({
      id: "impl2",
      runtime: "claude-code",
      agent_ref: "build-impl",
      profile: "default",
      cwd: "/tmp/work",
      permission_policy: "strict",
      model: "claude-opus-4-6",
      role: "builder",
      restore_policy: "fresh",
      label: "lead",
      session_source: { mode: "fork", ref: { kind: "native_id", value: "tok-1" } },
    });
  });

  it("enforces source lookup before early task refusal and refuses missing/invalid task", async () => {
    const { deps, calls } = makeDeps();
    const service = new SeatForkService(deps);

    const missingSource = await service.fork({
      sourceSession: "ghost@alpha",
      rigId: RIG_ID,
      pod: "build",
      member: "impl2",
      rigRoot: ".",
      task: undefined,
    });
    expect(missingSource.kind).toBe("source_not_found");

    const badTask = await service.fork({
      sourceSession: "build-impl@alpha",
      rigId: RIG_ID,
      pod: "build",
      member: "impl2",
      rigRoot: ".",
      task: "   ",
    });
    expect(badTask.kind).toBe("task_required");
    expect(calls.addRequests).toHaveLength(0);
  });

  it("enforces one-shot resume honesty and reclassifies failed node launch as fork_launch_failed", async () => {
    const noToken = makeDeps({
      forkSources: {
        source: () => SOURCE_SHAPE,
        resumeToken: () => ({ ok: true, result: { runtime: "claude-code", nativeId: null, nodeCwd: null } }),
      },
    });
    const resNoTok = await new SeatForkService(noToken.deps).fork({
      sourceSession: "build-impl@alpha",
      rigId: RIG_ID,
      pod: "build",
      member: "impl2",
      rigRoot: ".",
      task: "task-1",
    });
    expect(resNoTok.kind).toBe("resume_token_unavailable");
    expect(noToken.calls.addRequests).toHaveLength(0);

    const launchFailed = makeDeps({
      addMember: () =>
        Promise.resolve({
          supported: true,
          outcome: { ok: true, result: makeAddResult("failed", "tmux exited") },
        }),
    });
    const resLaunch = await new SeatForkService(launchFailed.deps).fork({
      sourceSession: "build-impl@alpha",
      rigId: RIG_ID,
      pod: "build",
      member: "impl2",
      rigRoot: ".",
      task: "task-1",
    });
    expect(resLaunch.kind).toBe("fork_launch_failed");
    if (resLaunch.kind === "fork_launch_failed") {
      expect(resLaunch.message).toContain("tmux exited");
      expect(resLaunch.result.node.logicalId).toBe("build.impl2");
    }
  });

  it("runs pre-capture admission before --keep-image capture, commits on success, and compensates on refusal", async () => {
    let captured = false;
    const refused = makeDeps({
      seatAdmission: makeAdmission([]),
      snapshotCapturer: {
        targetRoot: "/tmp/images",
        captureForFork: () => {
          captured = true;
          throw new Error("should not capture");
        },
      },
    });
    const resRefused = await new SeatForkService(refused.deps).fork({
      sourceSession: "build-impl@alpha",
      rigId: RIG_ID,
      pod: "build",
      member: "impl2",
      rigRoot: ".",
      keepImage: true,
      task: "task-closed",
    });
    expect(resRefused.kind).toBe("admission_refused");
    expect(captured).toBe(false);

    // Success commits the pinned image
    const okRun = makeDeps();
    const resOk = await new SeatForkService(okRun.deps).fork({
      sourceSession: "build-impl@alpha",
      rigId: RIG_ID,
      pod: "build",
      member: "impl2",
      rigRoot: ".",
      keepImage: true,
      task: "task-1",
    });
    expect(resOk.kind).toBe("forked");
    expect(okRun.calls.pinned).toHaveLength(1);
    expect(okRun.calls.committed).toHaveLength(1);
    expect(okRun.calls.discarded).toHaveLength(0);

    // Post-capture member_conflict discards and unpins the pending image
    const conflictRun = makeDeps({
      addMember: () =>
        Promise.resolve({
          supported: true,
          outcome: { ok: false, code: "member_conflict", message: "exists" },
        }),
    });
    const resConflict = await new SeatForkService(conflictRun.deps).fork({
      sourceSession: "build-impl@alpha",
      rigId: RIG_ID,
      pod: "build",
      member: "impl2",
      rigRoot: ".",
      keepImage: true,
      task: "task-1",
    });
    expect(resConflict.kind).toBe("add_member_refused");
    expect(conflictRun.calls.committed).toHaveLength(0);
    expect(conflictRun.calls.unpinned).toHaveLength(1);
    expect(conflictRun.calls.discarded).toHaveLength(1);

    // Retained seat on launch failure keeps image committed and appends retry message
    const seats = new Set(["build.impl"]);
    const launchFailKeep = makeDeps({
      targetRig: () => ({ name: "alpha", seats }),
      addMember: () => {
        seats.add("build.impl2");
        return Promise.resolve({ supported: true, outcome: { ok: true, result: makeAddResult("failed", "boot failed") } });
      },
    });
    const resRetained = await new SeatForkService(launchFailKeep.deps).fork({
      sourceSession: "build-impl@alpha",
      rigId: RIG_ID,
      pod: "build",
      member: "impl2",
      rigRoot: ".",
      keepImage: true,
      task: "task-1",
    });
    expect(resRetained.kind).toBe("fork_launch_failed");
    if (resRetained.kind === "fork_launch_failed") {
      expect(resRetained.retainedSeat).toBe("build.impl2");
      expect(resRetained.message).toContain("Kept seat build.impl2 and image fork-impl2 v1 pinned for retry.");
      expect(resRetained.image?.pinned).toBe(true);
    }
    expect(launchFailKeep.calls.committed).toHaveLength(1);
    expect(launchFailKeep.calls.discarded).toHaveLength(0);

    // Ambiguous pre-capture check returns image_ambiguous without capturing
    const ambiguous = makeDeps({
      agentImageLibrary: {
        assertCaptureUnambiguous: () => {
          throw new AgentImageError("image_ambiguous", "two roots", { roots: ["a", "b"] });
        },
        pinPending: () => undefined,
        commitPending: () => undefined,
        unpinPending: () => undefined,
        discardPending: () => undefined,
      },
    });
    const resAmbig = await new SeatForkService(ambiguous.deps).fork({
      sourceSession: "build-impl@alpha",
      rigId: RIG_ID,
      pod: "build",
      member: "impl2",
      rigRoot: ".",
      keepImage: true,
      task: "task-1",
    });
    expect(resAmbig.kind).toBe("image_ambiguous");
  });

  it("keeps SeatForkService free of HTTP/Hono transport concepts (F229 purity)", () => {
    const src = readFileSync(new URL("../src/domain/agent-images/seat-fork-service.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/\bfrom\s+["']hono["']/);
    expect(src).not.toMatch(/\bc\.json\(/);
    expect(src).not.toMatch(/\bnode:fs\b/);
  });
});
