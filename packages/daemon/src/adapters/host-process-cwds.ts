// workspaces-o2ic.3: which reader answers the worktree sweep's process-cwd port on this host. Linux reads /proc (linux-proc-cwds.ts); macOS asks
// lsof (darwin-lsof-cwds.ts). Any other host gets the /proc reader's named "unsupported" answer, which the sweep reports as an error line and
// which makes every would-be-idle tree UNREADABLE: never idle on a missing fact.
import type { ProcessCwds } from "../domain/worktree-sweep.js";
import { darwinLsofCwds, type LsofCwdsIo } from "./darwin-lsof-cwds.js";
import { linuxProcCwds, nodeProcCwdsIo, type ProcCwdsIo } from "./linux-proc-cwds.js";

export function hostProcessCwds(
  platform: NodeJS.Platform = process.platform,
  deps: { linux?: ProcCwdsIo; darwin?: LsofCwdsIo; openrigRootPids?: ProcCwdsIo["openrigRootPids"] } = {},
): () => Promise<ProcessCwds> {
  if (platform === "darwin") return darwinLsofCwds(deps.darwin);
  return linuxProcCwds(deps.linux ?? nodeProcCwdsIo(deps.openrigRootPids));
}
