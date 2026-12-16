// workspaces-pocg.37 (F613): Pure domain rules for Codex launch eligibility under herdr-core (hc).
// Zero I/O, zero process.env, zero child_process — the adapter (adapters/hc-runtime-requirements.ts) keeps only the probe.
// Design: design-hc-cutover-20261031.md sections 7, 14 and 15.

import { unknownDaemonSupportMessage, type CodexDaemonSupport } from "./codex-daemon-support.js";

// ── Codex: a minimum version ─────────────────────────────────────────────────────────────────────────────────────
// hc reads a program's state from OSC 7501. Codex began to emit it in 0.163.0 (openai/codex PR 52725, "Report
// terminal program status with OSC 7501", merged 2026-10-09, listed in the rust-v0.163.0 release notes). That is an
// argument from source and release notes. Measured on real seats (spike 4): 0.158 reported nothing, 0.166.0 did.
// Nothing between was run, so the floor OpenRig enforces is the lowest version that was measured.

/** The first release whose notes list OSC 7501 status reporting. Argued from source, not measured on a seat. */
export const CODEX_OSC_7501_FIRST_RELEASE = "0.163.0";
/** The lowest Codex a seat may run under hc: the lowest measured to report status (spike 4). Lower it toward
 *  CODEX_OSC_7501_FIRST_RELEASE only after a seat on 0.163 to 0.165 has been measured to report. */
export const CODEX_MINIMUM_VERSION = "0.166.0";

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  /** Dot-separated prerelease identifiers, or null for a release. */
  prerelease: string | null;
}

const SEMVER = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?/;

/** The first version in a tool's output (`codex-cli 0.166.0`, `0.163.0-alpha.1`), or null when there is none. */
export function parseSemVer(output: string): SemVer | null {
  const match = SEMVER.exec(output);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] ?? null };
}

/** Negative when `a` is older than `b`. A prerelease is older than its release, as in semver. */
export function compareSemVer(a: SemVer, b: SemVer): number {
  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  if (a.prerelease === b.prerelease) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  const left = a.prerelease.split(".");
  const right = b.prerelease.split(".");
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const l = left[i];
    const r = right[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    const ln = /^\d+$/.test(l) ? Number(l) : null;
    const rn = /^\d+$/.test(r) ? Number(r) : null;
    if (ln !== null && rn !== null) { if (ln !== rn) return ln < rn ? -1 : 1; continue; }
    if (ln !== null) return -1;
    if (rn !== null) return 1;
    if (l !== r) return l < r ? -1 : 1;
  }
  return 0;
}

export type CodexVersionCheck =
  | { kind: "ok"; version: string }
  | { kind: "too_old"; version: string; minimum: string }
  | { kind: "unknown"; detail: string };

/** Classifies one `codex --version` output. No version in it is `unknown`, never `ok`. */
export function checkCodexVersion(output: string, minimum: string = CODEX_MINIMUM_VERSION): CodexVersionCheck {
  const found = parseSemVer(output);
  if (!found) return { kind: "unknown", detail: "codex --version did not print a version" };
  const floor = parseSemVer(minimum);
  if (!floor) throw new Error(`minimum Codex version ${JSON.stringify(minimum)} is not a version`);
  const version = `${String(found.major)}.${String(found.minor)}.${String(found.patch)}${found.prerelease ? `-${found.prerelease}` : ""}`;
  return compareSemVer(found, floor) < 0 ? { kind: "too_old", version, minimum } : { kind: "ok", version };
}

export type CodexHcEligibility =
  | { readonly ok: true; readonly version: string }
  | { readonly ok: false; readonly reason: string; readonly check: CodexVersionCheck };

/** Pure domain verdict for whether a Codex version string satisfies the hc launch eligibility floor. */
export function codexHcEligibility(
  versionOutput: string,
  daemon: CodexDaemonSupport = { kind: "supported" },
  minimum: string = CODEX_MINIMUM_VERSION,
): CodexHcEligibility {
  const check = checkCodexVersion(versionOutput, minimum);
  const refusal = codexHcLaunchRefusal(check, daemon);
  if (refusal !== null) return { ok: false, reason: refusal, check };
  return { ok: true, version: check.kind === "ok" ? check.version : minimum };
}

/** One `codex --version` run: `runVersion` resolves with its output or rejects. Failure is `unknown`. */
export async function probeCodexVersion(runVersion: () => Promise<string>, minimum: string = CODEX_MINIMUM_VERSION): Promise<CodexVersionCheck> {
  let output: string;
  try {
    output = await runVersion();
  } catch (error) {
    const message = String(error instanceof Error ? error.message : error);
    const newline = message.indexOf("\n");
    const firstLine = newline === -1 ? message : message.slice(0, newline);
    return { kind: "unknown", detail: `codex --version failed: ${firstLine}` };
  }
  return checkCodexVersion(output, minimum);
}

export type CodexVersionDetector = (cwd: string) => Promise<CodexVersionCheck>;

/** The reason this Codex may not be a seat under hc, or null when it may. `daemon` is codex-daemon-support's answer. */
export function codexHcLaunchRefusal(version: CodexVersionCheck, daemon: CodexDaemonSupport): string | null {
  if (version.kind === "too_old") {
    return `Codex ${version.version} is older than ${version.minimum}, the oldest that reports its status to hc `
      + `(0.158 reported nothing). Seats on it lose activity state, so OpenRig did not launch it. Update the Codex the daemon's PATH finds.`;
  }
  if (version.kind === "unknown") {
    return `Cannot tell which Codex this seat would run (${version.detail}), so OpenRig did not launch it under hc. `
      + "Make sure `codex --version` runs in the seat's working directory with the daemon's PATH.";
  }
  if (daemon.kind === "unknown") return unknownDaemonSupportMessage(daemon.detail);
  if (daemon.kind === "legacy") {
    return "This Codex does not list --no-daemon. Under hc a Codex that shares one app-server daemon runs its commands "
      + "outside hc, so OpenRig did not launch it.";
  }
  return null;
}

/** The launch-time decision both Codex launch paths (prepareLaunch and resume) make when the host is hc: the version probe, then
 *  `codexHcLaunchRefusal` with the daemon-support answer the launch already has (one probe per launch). A probe that is not wired
 *  is not asked, as with `detectDaemonSupport` itself ("absent keeps the existing invocation"): production wires both in startup.ts,
 *  which a test pins, and an adapter composed without them (a fixture) is not refused for it. Returns the refusal text, or null. */
export async function codexHcPreflight(
  cwd: string,
  detectVersion: CodexVersionDetector | undefined,
  daemonSupport: CodexDaemonSupport | undefined,
): Promise<string | null> {
  const version: CodexVersionCheck = detectVersion ? await detectVersion(cwd) : { kind: "ok", version: CODEX_MINIMUM_VERSION };
  return codexHcLaunchRefusal(version, daemonSupport ?? { kind: "supported" });
}

// ── Codex: no self-update & --no-daemon launch command checks ────────────────────────────────────────────────────

export const CODEX_UPDATE_CHECK_KEY = "check_for_update_on_startup";

/** Splits a command the way a POSIX shell would, for plain words, single and double quotes and backslashes.
 *  Only what shellQuote produces and the launch builders type; no expansion, no operators. */
export function splitShellWords(command: string): string[] {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === undefined) break;
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) throw new Error("unterminated single quote");
      current += command.slice(i + 1, end);
      i = end;
      inWord = true;
    } else if (c === '"') {
      inWord = true;
      for (i++; i < command.length && command[i] !== '"'; i++) {
        let ch = command[i];
        if (ch === undefined) break;
        const next = command[i + 1];
        if (ch === "\\" && next !== undefined && '"\\$`'.includes(next)) {
          i++;
          ch = next;
        }
        current += ch;
      }
      if (i >= command.length) throw new Error("unterminated double quote");
    } else if (c === "\\") {
      const next = command[i + 1];
      if (next !== undefined) {
        i++;
        current += next;
      } else {
        current += c;
      }
      inWord = true;
    } else if (/\s/.test(c)) {
      if (inWord) { words.push(current); current = ""; inWord = false; }
    } else {
      current += c;
      inWord = true;
    }
  }
  if (inWord) words.push(current);
  return words;
}

/** The words of a Codex launch before any `--`, which ends options. */
function codexOptionWords(argv: readonly string[]): readonly string[] {
  const end = argv.indexOf("--");
  return end < 0 ? argv : argv.slice(0, end);
}

/** True when the last `-c`/`--config` override of the update check in `argv` turns it off. The last one wins, so
 *  `-c check_for_update_on_startup=false ... -c check_for_update_on_startup=true` is on. */
export function codexArgvDisablesUpdateCheck(argv: readonly string[]): boolean {
  const words = codexOptionWords(argv);
  let state: boolean | null = null;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === undefined) continue;
    let override: string | undefined;
    if ((word === "-c" || word === "--config") && i + 1 < words.length) override = words[++i];
    else if (word.startsWith("--config=")) override = word.slice("--config=".length);
    if (override === undefined) continue;
    const eq = override.indexOf("=");
    if (eq < 0 || override.slice(0, eq).trim() !== CODEX_UPDATE_CHECK_KEY) continue;
    state = override.slice(eq + 1).trim() === "false" ? true : false;
  }
  return state === true;
}

/** True when the argv runs Codex with --no-daemon. Codex accepts it before or after resume/fork (its own test
 *  `resume_and_fork_preserve_no_daemon`), so position is not checked. */
export function codexArgvUsesNoDaemon(argv: readonly string[]): boolean {
  return codexOptionWords(argv).includes("--no-daemon");
}

/** The same two checks on a typed command line, as the tmux-era builders produce it. A line that cannot be split
 *  (an unterminated quote) passes neither. */
export function codexCommandDisablesUpdateCheck(command: string): boolean {
  try { return codexArgvDisablesUpdateCheck(splitShellWords(command)); } catch { return false; }
}
export function codexCommandUsesNoDaemon(command: string): boolean {
  try { return codexArgvUsesNoDaemon(splitShellWords(command)); } catch { return false; }
}
