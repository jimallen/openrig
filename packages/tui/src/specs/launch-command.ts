import { isAbsolute } from "node:path";

// workspaces-egy6.3: what a launch is and the command line that shows it. Pure (node:path only): render.ts reads this module, never launch.ts
// (the spawn).

export interface SpecLaunch { source: string; folder: string; host: string }

export function launchArgs(launch: SpecLaunch): string[] {
  if (!launch.folder || !isAbsolute(launch.folder)) throw new Error("Choose an absolute working folder with launch-folder /path first.");
  // Name-form input deliberately retains rig up's library/existing-rig collision handling.
  // No --yes, --existing, fresh, provider adaptation or retry is introduced here.
  return ["up", "--cwd", launch.folder, ...(launch.host && launch.host !== "local" ? ["--host", launch.host] : []), "--", launch.source];
}

export function launchCommand(launch: SpecLaunch): string {
  return (launch.host === "local" ? "OPENRIG_HOST_SELECTED=local " : "") + ["rig", ...launchArgs(launch)].map(s => /^[\w/.:=-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`).join(" ");
}
