import path from "node:path";
import { LAUNCHD_THROTTLE_SECONDS, launchdDaemonLabel } from "./launchd-daemon-route.js";

export interface LaunchdTemplateInput {
  home: string;
  userHome: string;
  node: string;
  rig: string;
  user: string;
  shell: string;
  path: string;
}

/** Render only: installation and replacement of a live job remain an operator action. */
export function renderLaunchdDaemonPlist(input: LaunchdTemplateInput): { label: string; plist: string } {
  for (const [key, value] of Object.entries(input) as [keyof LaunchdTemplateInput, string][]) {
    if (!value || Array.from(value).some((character) => { const code = character.charCodeAt(0); return code < 32 || code === 127; })) throw new Error(`Invalid launchd template ${key}.`);
  }
  for (const key of ["home", "userHome", "node", "rig", "shell"] as const) {
    if (!path.isAbsolute(input[key])) throw new Error(`Launchd template ${key} must be absolute.`);
  }
  const label = launchdDaemonLabel(input.home);
  const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
  const str = (s: string) => `<string>${xml(s)}</string>`;
  const environment = { HOME: input.userHome, USER: input.user, SHELL: input.shell, PATH: input.path, OPENRIG_HOME: input.home };
  const env = Object.entries(environment).map(([key, value]) => `<key>${key}</key>${str(value)}`).join("\n    ");
  const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n  <key>Label</key>${str(label)}\n  <key>ProgramArguments</key><array>${[input.node, input.rig, "daemon", "start", "--supervised"].map(str).join("")}</array>\n  <key>EnvironmentVariables</key><dict>\n    ${env}\n  </dict>\n  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>\n  <key>ThrottleInterval</key><integer>${String(LAUNCHD_THROTTLE_SECONDS)}</integer>\n  <key>ExitTimeOut</key><integer>20</integer>\n  <key>StandardOutPath</key>${str(path.join(input.home, "launchd-supervisor.log"))}\n  <key>StandardErrorPath</key>${str(path.join(input.home, "launchd-supervisor.log"))}\n</dict></plist>\n`;
  return { label, plist };
}
