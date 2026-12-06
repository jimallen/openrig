import type Database from "better-sqlite3";
import { NodeLauncher } from "../domain/node-launcher.js";
import { StartupOrchestrator } from "../domain/startup-orchestrator.js";
import type { ComposedRigRepository } from "./compose-rig-repository.js";
import { nodeCodexSeatHomeFs } from "./node-codex-seat-home-fs.js";
import { nodeCwdFs } from "./node-cwd-fs.js";
import { nodeProjectRigFiles } from "./node-project-rig-files.js";
import { SqliteNodeLauncherStorage } from "./sqlite-node-launcher-storage.js";
import { SqliteStartupContextWriter } from "./sqlite-startup-context.js";

type NodeLauncherDomainDeps = ConstructorParameters<typeof NodeLauncher>[0];
type StartupOrchestratorDomainDeps = ConstructorParameters<typeof StartupOrchestrator>[0];

type NodeLauncherDeps = Omit<NodeLauncherDomainDeps, "rigRepo" | "storage" | "codexSeatHomeFs" | "cwdFs" | "projectRigFiles"> & {
  db: Database.Database;
  storage?: NodeLauncherDomainDeps["storage"];
  codexSeatHomeFs?: NodeLauncherDomainDeps["codexSeatHomeFs"];
  cwdFs?: NodeLauncherDomainDeps["cwdFs"];
  projectRigFiles?: NodeLauncherDomainDeps["projectRigFiles"];
};
type StartupOrchestratorDeps = Omit<StartupOrchestratorDomainDeps, "rigRepo" | "startupContext"> & {
  db: Database.Database;
  startupContext?: StartupOrchestratorDomainDeps["startupContext"];
};

/** Bind a launcher to the repository used by its SQLite transaction. */
export function composeNodeLauncher(rig: ComposedRigRepository, deps: NodeLauncherDeps): NodeLauncher {
  const { db, storage, codexSeatHomeFs, cwdFs, projectRigFiles, ...domainDeps } = deps;
  if (deps.personaLaunchWriter && !deps.personaLaunchWriter.sharesConnectionWith(db)) throw new Error("NodeLauncher: personaLaunchWriter must share the same db handle");
  if (!rig.connection.sharesConnectionWith(db)) throw new Error("NodeLauncher: rigRepo must share the same db handle");
  return new NodeLauncher({ ...domainDeps, rigRepo: rig.repository, storage: storage ?? new SqliteNodeLauncherStorage(db), codexSeatHomeFs: codexSeatHomeFs ?? nodeCodexSeatHomeFs, cwdFs: cwdFs ?? nodeCwdFs, projectRigFiles: projectRigFiles ?? nodeProjectRigFiles, host: deps.host, workspaceRepository: deps.workspaceRepository, codexConfigWritePolicy: deps.codexConfigWritePolicy, launchGenerations: deps.launchGenerations, claudeHomeRead: deps.claudeHomeRead });
}

/** Bind a startup to the repository used by its SQLite transaction. */
export function composeStartupOrchestrator(rig: ComposedRigRepository, deps: StartupOrchestratorDeps): StartupOrchestrator {
  const { db, startupContext, ...domainDeps } = deps;
  if (deps.personaLaunchWriter && !deps.personaLaunchWriter.sharesConnectionWith(db)) throw new Error("StartupOrchestrator: personaLaunchWriter must share the same db handle");
  if (!deps.sessionRecords.sharesConnectionWith(db)) throw new Error("StartupOrchestrator: sessionRecords must share the same db handle");
  if (!deps.eventBus.sharesConnectionWith(db)) throw new Error("StartupOrchestrator: eventBus must share the same db handle");
  if (!deps.nativePermissions.sharesConnectionWith(db)) throw new Error("StartupOrchestrator: nativePermissions must share the same db handle");
  if (!rig.connection.sharesConnectionWith(db)) throw new Error("StartupOrchestrator: rigRepo must share the same db handle");
  return new StartupOrchestrator({ ...domainDeps, rigRepo: rig.repository, startupContext: startupContext ?? new SqliteStartupContextWriter(db), host: deps.host, listProcesses: deps.listProcesses, seatHistory: deps.seatHistory, seatInventoryFacts: deps.seatInventoryFacts, nativePermissions: deps.nativePermissions, outboxPorts: deps.outboxPorts, sleep: deps.sleep });
}
