import { NodeLauncher } from "../domain/node-launcher.js";
import { StartupOrchestrator } from "../domain/startup-orchestrator.js";
import type { ComposedRigRepository } from "./compose-rig-repository.js";

type NodeLauncherDeps = Omit<ConstructorParameters<typeof NodeLauncher>[0], "rigRepo">;
type StartupOrchestratorDeps = Omit<ConstructorParameters<typeof StartupOrchestrator>[0], "rigRepo">;

/** Bind a launcher to the repository used by its SQLite transaction. */
export function composeNodeLauncher(rig: ComposedRigRepository, deps: NodeLauncherDeps): NodeLauncher {
  if (deps.personaLaunchWriter && !deps.personaLaunchWriter.sharesConnectionWith(deps.db)) throw new Error("NodeLauncher: personaLaunchWriter must share the same db handle");
  if (!rig.connection.sharesConnectionWith(deps.db)) throw new Error("NodeLauncher: rigRepo must share the same db handle");
  return new NodeLauncher({ ...deps, rigRepo: rig.repository, host: deps.host, workspaceRepository: deps.workspaceRepository, codexConfigWritePolicy: deps.codexConfigWritePolicy, launchGenerations: deps.launchGenerations, claudeHomeRead: deps.claudeHomeRead });
}

/** Bind a startup to the repository used by its SQLite transaction. */
export function composeStartupOrchestrator(rig: ComposedRigRepository, deps: StartupOrchestratorDeps): StartupOrchestrator {
  if (deps.personaLaunchWriter && !deps.personaLaunchWriter.sharesConnectionWith(deps.db)) throw new Error("StartupOrchestrator: personaLaunchWriter must share the same db handle");
  if (!deps.sessionRecords.sharesConnectionWith(deps.db)) throw new Error("StartupOrchestrator: sessionRecords must share the same db handle");
  if (deps.db !== deps.eventBus.db) throw new Error("StartupOrchestrator: eventBus must share the same db handle");
  if (!deps.nativePermissions.sharesConnectionWith(deps.db)) throw new Error("StartupOrchestrator: nativePermissions must share the same db handle");
  if (!rig.connection.sharesConnectionWith(deps.db)) throw new Error("StartupOrchestrator: rigRepo must share the same db handle");
  return new StartupOrchestrator({ ...deps, rigRepo: rig.repository, host: deps.host, listProcesses: deps.listProcesses, seatHistory: deps.seatHistory, seatInventoryFacts: deps.seatInventoryFacts, nativePermissions: deps.nativePermissions, outboxPorts: deps.outboxPorts, sleep: deps.sleep });
}
