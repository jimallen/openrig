import { describe, expect, it, vi } from "vitest";
import { BundleInstallOperation, type BundleInstallRequest } from "../src/domain/bundle/bundle-install-operation.js";
import type { BootstrapResult } from "../src/domain/bootstrap-orchestrator.js";
import type { BundleContentRouting } from "../src/domain/bundle/bundle-content-routing.js";
import { rigId } from "../src/domain/rig-id.js";

const request: BundleInstallRequest = {
  bundlePath: "/bundles/team.rigbundle", plan: false, autoApprove: true,
  nonInterruptive: undefined, targetRoot: "/target", cwdOverride: undefined,
  skipVersionCheck: false, cliVersion: "1.2.3", force: false,
};
const metadata = {
  bundleManifest: { name: "bundle", version: "2", provenance: { source_host: "author-host" } },
  rigName: "team",
};

function fixture(result: BootstrapResult, routing: BundleContentRouting = {}) {
  const audit: string[] = [];
  const precheck = vi.fn().mockReturnValue(null);
  const bootstrap = vi.fn().mockResolvedValue(result);
  const routeBundleContents = vi.fn().mockResolvedValue(routing);
  const failRun = vi.fn().mockReturnValue(true);
  const operation = new BundleInstallOperation({
    lifecycle: {
      bundleConflictPrecheck: precheck,
      bootstrap,
      routeBundleContents,
      failRun,
      startRun: () => ({
        id: "run-1", sourceKind: "rig_bundle", sourceRef: request.bundlePath,
        status: "running", rigId: null, createdAt: "2026-01-01T00:00:00Z", appliedAt: null,
      }),
    },
    factsAvailable: true,
    lifecycleHeld: () => undefined,
    auditFsOps: {
      appendFile: (_path, content) => { audit.push(content); },
      readFile: () => "",
      exists: () => false,
      mkdirp: () => undefined,
    },
    auditPath: () => "/home/bundle-audit.jsonl",
    now: () => "2026-01-01T00:00:00Z",
    daemonVersion: () => "4.5.6",
  });
  return { operation, audit, precheck, bootstrap, routeBundleContents, failRun };
}

describe("bundle install operation", () => {
  it("keeps the early bundle-install conflict before bootstrap and before audit", async () => {
    const setup = fixture({ runId: "unused", status: "planned", stages: [], errors: [], warnings: [] });
    const conflict = { error: "Bundle install conflict check failed", status: "not_attempted" as const,
      detail: "running", bundleInstall: { offered: { name: "bundle", version: "2", source: request.bundlePath },
        existing: [], resolutions: [] }, conflicts: [], resolutions: [] };
    setup.precheck.mockReturnValue(conflict);
    const outcome = await setup.operation.execute({ ...request, plan: true }, metadata);
    expect(outcome).toEqual({ kind: "conflict", conflict });
    expect(setup.precheck).toHaveBeenCalledWith(expect.objectContaining({
      policy: "bundle_install", rigName: "team", force: false,
      offered: { name: "bundle", version: "2", source: request.bundlePath },
    }));
    expect(setup.bootstrap).not.toHaveBeenCalled();
    expect(setup.audit).toEqual([]);
  });

  it("routes a completed legacy bundle after bootstrap and writes a success audit", async () => {
    const setup = fixture(
      { runId: "run-1", status: "completed", stages: [], errors: [], warnings: [], rigId: rigId("rig-1") },
      { routingFailures: [{ kind: "skills", error: "unreadable" }] },
    );
    const outcome = await setup.operation.execute(request, metadata);
    expect(outcome.kind).toBe("completed");
    if (outcome.kind !== "completed") return;
    expect(outcome.response).toMatchObject({
      runId: "run-1", routingFailures: [{ kind: "skills", error: "unreadable" }],
      warnings: ["Bundle skills routing failed: unreadable"],
    });
    expect(setup.routeBundleContents).toHaveBeenCalledExactlyOnceWith(request.bundlePath);
    expect(JSON.parse(setup.audit[0] ?? "{}")).toMatchObject({
      installedAt: "2026-01-01T00:00:00Z", outcome: "success", bundlePath: request.bundlePath,
      targetRigId: "rig-1", targetRigName: "team", sourceHost: "author-host",
      cliVersion: "1.2.3", daemonVersion: "4.5.6",
      routingFailures: [{ kind: "skills", error: "unreadable" }],
    });
  });

  it("uses pre-launch routing on a partial apply without rerouting or repeating warnings", async () => {
    const failure = { kind: "contextPacks" as const, error: "full" };
    const setup = fixture({
      runId: "run-1", status: "partial", stages: [], errors: [],
      warnings: ["Bundle contextPacks routing failed: full"], bundleRouting: { routingFailures: [failure] },
    });
    const outcome = await setup.operation.execute(request, metadata);
    expect(outcome.kind).toBe("partial");
    if (outcome.kind !== "partial") return;
    expect(outcome.response.warnings).toEqual(["Bundle contextPacks routing failed: full"]);
    expect(outcome.response).not.toHaveProperty("bundleRouting");
    expect(setup.routeBundleContents).not.toHaveBeenCalled();
    expect(JSON.parse(setup.audit[0] ?? "{}")).toMatchObject({ outcome: "partial", routingFailures: [failure] });
  });

  it("does not audit a plan and records an apply failure without a target rig", async () => {
    const setup = fixture({ runId: "run-1", status: "failed", stages: [], errors: ["failed"], warnings: [] });
    expect((await setup.operation.execute({ ...request, plan: true }, metadata)).kind).toBe("plan");
    expect(setup.audit).toEqual([]);
    expect((await setup.operation.execute(request, metadata)).kind).toBe("failed");
    expect(JSON.parse(setup.audit[0] ?? "{}")).toMatchObject({ outcome: "failed", targetRigName: "team" });
    expect(JSON.parse(setup.audit[0] ?? "{}")).not.toHaveProperty("targetRigId");
  });

  it("settles a thrown apply as failed and writes the failed audit", async () => {
    const setup = fixture({ runId: "unused", status: "failed", stages: [], errors: [], warnings: [] });
    setup.bootstrap.mockRejectedValue(new Error("unsettled boom"));
    const outcome = await setup.operation.execute(request, metadata);
    expect(outcome).toEqual({ kind: "apply_error", runId: "run-1", error: "unsettled boom" });
    expect(setup.failRun).toHaveBeenCalledWith(expect.objectContaining({ id: "run-1" }), "unsettled boom");
    expect(JSON.parse(setup.audit[0] ?? "{}")).toMatchObject({ outcome: "failed", bundlePath: request.bundlePath });
  });
});
