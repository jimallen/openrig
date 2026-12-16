// A tested baseline, not an enforced minimum. Pi 1.3.0 is the qualified baseline (CHANGELOG.md, Unreleased);
// docs/releases/v0.5.15.md records the earlier 0.87.1 qualification.
const TESTED_PI_VERSION = "1.3.0";

/** The daemon and pane may resolve different executables. Never turn a
 * version observation into a new launch refusal or echo arbitrary stdout. */
export function piVersionNotice(output: string, probed: { seatExecutable?: string } = {}): string {
  const match = /^(?:pi\s+)?v?(\d{1,6}\.\d{1,6}\.\d{1,6})(?:[-+][\w.-]{1,40})?$/i.exec(output.trim());
  const version = match?.[1];
  if (version === undefined) return "Pi version unknown: 'pi --version' did not return a recognized version; launch continues. Check 'pi --version' in the pane's shell.";
  const parts = version.split(".").map(Number);
  const baseline = TESTED_PI_VERSION.split(".").map(Number);
  const difference = parts.map((part, i) => {
    const base = baseline[i];
    if (base === undefined) throw new Error(`piVersionNotice: baseline version ${TESTED_PI_VERSION} missing component ${String(i)}`);
    return part - base;
  }).find(value => value !== 0) ?? 0;
  return difference < 0
    ? `Pi version ${version} is older than OpenRig's tested baseline ${TESTED_PI_VERSION}; compatibility is unverified and launch continues. Update with 'npm install -g @earendil-works/pi-coding-agent', then check 'command -v pi' in the pane's shell.`
    : probed.seatExecutable !== undefined
      // workspaces-o9o.65, reconciled in o9o.11: the PATH comes from a login shell started the way a seat's terminal is (interactive, on a pty).
      ? `Pi ${version} at ${probed.seatExecutable}, as a login shell started the way a seat's is resolves it; this does not verify provider access. Credentials are checked for the managed seat before Pi starts.`
      : `Pi version ${version} answered on the daemon's PATH; this does not verify the pane's executable or provider access. Credentials are checked for the managed seat before Pi starts.`;
}
