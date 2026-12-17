// OF-168 (a3): createApp's same-db-handle guards. z4 pinned the sessionRegistry guard (OF-158) and down-route.test.ts pins the
// teardownOrchestrator guard; the other guards (below) had no row, so deleting any one of them survived the whole suite.
//
// Production consequence: a service built on a different database handle than the rig repository writes to a database the rest
// of the app never reads. A snapshot would be captured into a store restore cannot see, a claim would be recorded where the rig
// list does not look, and an instantiated pod would be absent from `rig ps`. The daemon builds every service on one handle in
// startup.ts createDaemon and passes them to createApp (server.ts); these guards fail the boot if that ever drifts.
//
// Census (instrument: `grep -c "must share the same db handle" src/server.ts` at the base e38e10c3 = 18 lines: 1 comment + 17 throws, each read in createApp):
// 16 guards = eventBus + sessionRegistry + teardownOrchestrator (already pinned) + 13 pinned here. One row per guard, each killed by deleting that guard alone.
import { describe, expect, it } from "vitest";
import { createApp } from "../src/server.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import type { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import type { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SessionReconciler } from "../src/domain/session-reconciler.js";
import { PsProjectionService } from "../src/domain/ps-projection.js";
import { BootstrapRepository } from "../src/domain/bootstrap-repository.js";
import type { PackageRepository } from "../src/domain/bundle/package-repository.js";
import type { InstallRepository } from "../src/domain/install-repository.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";

const GUARDED = [
  "snapshotRepo", "snapshotCapture", "restoreOrchestrator", "rigSpecExporter", "rigSpecPreflight", "rigInstantiator",
  "packageRepo", "installRepo", "bootstrapRepo", "discoveryRepo", "sessionReconciler",
  "psProjectionService", "podInstantiator",
] as const;

// Each guard throws "createApp: <name> must share the same db handle" (server.ts createApp); spelled out so a rename shows.
const MESSAGE: Record<(typeof GUARDED)[number], string> = {
  snapshotRepo: "createApp: snapshotRepo must share the same db handle",
  snapshotCapture: "createApp: snapshotCapture must share the same db handle",
  restoreOrchestrator: "createApp: restoreOrchestrator must share the same db handle",
  rigSpecExporter: "createApp: rigSpecExporter must share the same db handle",
  rigSpecPreflight: "createApp: rigSpecPreflight must share the same db handle",
  rigInstantiator: "createApp: rigInstantiator must share the same db handle",
  packageRepo: "createApp: packageRepo must share the same db handle",
  installRepo: "createApp: installRepo must share the same db handle",
  bootstrapRepo: "createApp: bootstrapRepo must share the same db handle",
  discoveryRepo: "createApp: discoveryRepo must share the same db handle",
  sessionReconciler: "createApp: sessionReconciler must share the same db handle",
  psProjectionService: "createApp: psProjectionService must share the same db handle",
  podInstantiator: "createApp: podInstantiator must share the same db handle",
};

// workspaces-pocg.9 U5 / workspaces-pocg.30: services behind ports carry connection identity at the adapter edge.
function sharesHandle(
  service: { db: unknown } | { sharesConnectionWith(handle: unknown): boolean } | DiscoveryRepository | SessionReconciler | SnapshotRepository | SnapshotCapture | RigTeardownOrchestrator | PsProjectionService | PackageRepository | InstallRepository | BootstrapRepository,
  handle: unknown,
): boolean {
  if (service instanceof SessionReconciler) return sqliteConnectionOf(service.reconcilerStorage).sharesConnectionWith(handle);
  if (service instanceof SnapshotCapture) return sqliteConnectionOf(service.captureStore).sharesConnectionWith(handle);
  if (service instanceof RigTeardownOrchestrator) return sqliteConnectionOf(service.teardownStorage).sharesConnectionWith(handle);
  if (service instanceof PsProjectionService) return sqliteConnectionOf(service.projectionFacts).sharesConnectionWith(handle);
  if (service instanceof BootstrapRepository) return sqliteConnectionOf(service.bootstrapRecords).sharesConnectionWith(handle);
  if ("sharesConnectionWith" in service) return service.sharesConnectionWith(handle);
  if ("db" in service) return service.db === handle;
  return sqliteConnectionOf(service).sharesConnectionWith(handle);
}

function omitApp<T extends { app: unknown }>(obj: T): Omit<T, "app"> {
  const rest = { ...obj };
  Reflect.deleteProperty(rest, "app");
  return rest;
}

describe("OF-168: every createApp same-handle guard is pinned by its own row", () => {
  it("control: the app built from services on one handle is created", () => {
    const setup = omitApp(createTestApp(createFullTestDb()));
    const services = { ...setup, rigSpecExporter: setup.composedRigSpecExporter, rigSpecPreflight: setup.composedRigSpecPreflight, restoreOrchestrator: setup.composedRestore };
    expect(() => createApp(services)).not.toThrow();
  });

  it.each(GUARDED)("throws, naming %s, when only that service sits on another handle", (key) => {
    const setup = omitApp(createTestApp(createFullTestDb()));
    const services = { ...setup, rigSpecExporter: setup.composedRigSpecExporter, rigSpecPreflight: setup.composedRigSpecPreflight, restoreOrchestrator: setup.composedRestore };
    const foreignSetup = createTestApp(createFullTestDb());
    const foreign = { ...foreignSetup, rigSpecExporter: foreignSetup.composedRigSpecExporter, rigSpecPreflight: foreignSetup.composedRigSpecPreflight, restoreOrchestrator: foreignSetup.composedRestore };
    expect(sharesHandle(foreign[key], services.db), "precondition: the foreign service really is on another handle").toBe(false);
    expect(sharesHandle(services[key], services.db), "control: the service built with the rest shares the handle").toBe(true);
    expect(() => createApp(Object.assign({ hostEnvironment: fixedHostEnvironment(),}, services, { [key]: foreign[key] }))).toThrow(MESSAGE[key]);
  });
});
