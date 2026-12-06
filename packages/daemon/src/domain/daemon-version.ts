/**
 * Pure domain parser for the daemon's package.json version fallback (when BUILD_INFO.semver is unstamped).
 * Filesystem reads live in `adapters/node-daemon-version.ts`.
 */
export function parseDaemonPackageVersion(rawPackageJson: string): string {
  try {
    const pkg = JSON.parse(rawPackageJson) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}
