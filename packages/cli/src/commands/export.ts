import { Command } from "commander";
import { writeTextAtomically } from "../atomic-text-write.js";
import { DaemonClient } from "../client.js";
import {
  decodeRefusalPayload,
  formatHumanRefusal,
  isDaemonResponseError,
  printRefusalHint,
  refusalHintLine,
  reportGuidedRedirect,
} from "../daemon-refusal.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";

function handleExportGuidedRefusal(response: { status: number; data: unknown }): boolean {
  if (reportGuidedRedirect(response, false)) return true;
  const payload = decodeRefusalPayload(response.data);
  if (refusalHintLine(payload) === null) return false;
  console.error(formatHumanRefusal(payload, response.status));
  printRefusalHint(payload);
  process.exitCode = 1;
  return true;
}

export interface ExportDeps extends StatusDeps {
  writeFile: (path: string, content: string) => void;
}

export function exportCommand(depsOverride?: ExportDeps): Command {
  const cmd = new Command("export").description("Export a rig spec as YAML");
  const getDeps = (): ExportDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
    writeFile: (p, content) => { writeTextAtomically(p, content, "export"); },
  };

  cmd
    .argument("<rigId>", "Rig ID to export")
    .option("-o, --output <path>", "Output file path", "rig.yaml")
    .action(async (rigId: string, opts: { output: string }) => {
      const deps = getDeps();
      const status = await getDaemonStatus(deps.lifecycleDeps);

      if (!daemonStatusGuard(status)) return;

      const client = deps.clientFactory(getDaemonUrl(status));
      const res = await client.getText(`/api/rigs/${encodeURIComponent(rigId)}/spec`);

      if (handleExportGuidedRefusal(res)) return;
      if (res.status === 404) {
        console.error(`Rig '${rigId}' not found`);
        process.exitCode = 1;
      } else if (isDaemonResponseError(res)) {
        console.error(`Export failed: ${res.data}`);
        process.exitCode = 1;
      } else {
        deps.writeFile(opts.output, res.data);
        console.log(`Exported to ${opts.output}`);
      }
    });

  return cmd;
}
