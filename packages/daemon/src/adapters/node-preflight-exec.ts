// workspaces-pocg.3 step 4: the node implementation of the domain's ShellExec for the preflight's runtime probes (domain/shell-exec.ts): a synchronous shell run bounded to ten seconds,
// from the folder runtimeVersionProbeCwd picks for a `<runtime> --version` probe, wrapped in the named sync site.
import { execSync } from "node:child_process";
import { runSyncSite } from "../domain/sync-site-wrap.js";
import type { ShellExec } from "../domain/shell-exec.js";
import { runtimeVersionProbeCwd } from "./preflight-exec.js";

export function createNodePreflightExec(site: string): ShellExec {
  return (cmd) => Promise.resolve().then(() => runSyncSite(site, () =>
    execSync(cmd, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], timeout: 10_000, cwd: runtimeVersionProbeCwd(cmd) })
  ));
}
