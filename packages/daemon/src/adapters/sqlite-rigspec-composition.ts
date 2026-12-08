import { RigSpecExporter } from "../domain/rigspec-exporter.js";
import { RigSpecPreflight } from "../domain/rigspec-preflight.js";
import type { ComposedRigRepository } from "./compose-rig-repository.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

type ExporterDeps = Omit<ConstructorParameters<typeof RigSpecExporter>[0], "rigRepo">;
type PreflightDeps = Omit<ConstructorParameters<typeof RigSpecPreflight>[0], "rigRepo">;

/** The service and the connection of the repository it actually reads, built together. */
export class ComposedRigSpecExporter {
  readonly service: RigSpecExporter;
  readonly #rig: ComposedRigRepository;
  private constructor(rig: ComposedRigRepository, deps: ExporterDeps) {
    if (!rig.connection.isConnectionSharedBy(sqliteConnectionOf(deps.sessionRegistry.sessionRecords))) {
      throw new Error("RigSpecExporter: rigRepo and sessionRegistry must share the same db handle");
    }
    if (deps.podRepo && !rig.connection.isConnectionSharedBy(sqliteConnectionOf(deps.podRepo))) {
      throw new Error("RigSpecExporter: podRepo must share the same db handle");
    }
    this.#rig = rig;
    this.service = new RigSpecExporter({ ...deps, rigRepo: rig.repository });
  }
  static compose(rig: ComposedRigRepository, deps: ExporterDeps): ComposedRigSpecExporter {
    return new ComposedRigSpecExporter(rig, deps);
  }
  sharesConnectionWith(handle: unknown): boolean { return this.#rig.connection.sharesConnectionWith(handle); }
}

/** The preflight and its repository identity travel together at the edge. */
export class ComposedRigSpecPreflight {
  readonly service: RigSpecPreflight;
  readonly #rig: ComposedRigRepository;
  private constructor(rig: ComposedRigRepository, deps: PreflightDeps) {
    this.#rig = rig;
    this.service = new RigSpecPreflight({ ...deps, host: deps.host, rigRepo: rig.repository });
  }
  static compose(rig: ComposedRigRepository, deps: PreflightDeps): ComposedRigSpecPreflight {
    return new ComposedRigSpecPreflight(rig, deps);
  }
  sharesConnectionWith(handle: unknown): boolean { return this.#rig.connection.sharesConnectionWith(handle); }
}

export const composeRigSpecExporter = (rig: ComposedRigRepository, deps: ExporterDeps): ComposedRigSpecExporter => ComposedRigSpecExporter.compose(rig, deps);
export const composeRigSpecPreflight = (rig: ComposedRigRepository, deps: PreflightDeps): ComposedRigSpecPreflight => ComposedRigSpecPreflight.compose(rig, deps);
