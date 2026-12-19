// OPR.0.3.4.7 — Codex profile-v2 preflight: profile-LOAD proof via Codex's
// own loader. A profile that file-exists-but-won't-load (legacy
// [profiles.<name>] table present) MUST FAIL — not just the missing-file case.
// Shared by rigspec-preflight (pre-launch per Codex node) and
// codex-runtime-adapter (pre-restore/launch for stored Codex nodes).

/** A refused profile always carries the reason that launch will report. */
export type CodexProfileProbeResult =
  | { ok: true; profile: string; error?: never; migrationHint?: never }
  | { ok: false; profile: string; error: string; migrationHint?: string };

/** Discriminated outcome returned by a CodexProfileProbe adapter. */
export type CodexProfileLoadOutcome =
  | { kind: "loaded" }
  | { kind: "legacy_table"; reason: string }
  | { kind: "failed"; reason: string }
  | { kind: "timed_out"; timeoutMs: number };

/** Outbound port that probes whether Codex can load a profile within timeoutMs. */
export type CodexProfileProbe = (
  profile: string,
  timeoutMs: number,
) => Promise<CodexProfileLoadOutcome>;

export const DEFAULT_CODEX_PROFILE_PROBE_TIMEOUT_MS = 10_000;

/** Translate a typed Codex profile load outcome into the domain preflight verdict. */
export function interpretCodexProfileLoadOutcome(
  profile: string,
  outcome: CodexProfileLoadOutcome,
  codexHome: string,
): CodexProfileProbeResult {
  if (outcome.kind === "loaded") {
    return { ok: true, profile };
  }
  if (outcome.kind === "legacy_table") {
    return {
      ok: false,
      profile,
      error: `Codex profile '${profile}' failed to load: ${outcome.reason}`,
      migrationHint: `Move the profile settings into ${codexHome}/${profile}.config.toml and remove the legacy [profiles.${profile}] table/selector from config.toml.`,
    };
  }
  const reason = outcome.kind === "timed_out"
    ? `Codex profile probe timed out after ${String(outcome.timeoutMs)}ms`
    : outcome.reason;
  return {
    ok: false,
    profile,
    error: `Codex profile '${profile}' failed to load: ${reason}`,
    migrationHint: `Check ${codexHome}/${profile}.config.toml is valid TOML (an absent file is OK — Codex default-layers it). Run 'codex -p ${profile} mcp list' ${codexHome === "~/.codex" ? "manually" : "with the same CODEX_HOME"} to diagnose.`,
  };
}

export async function verifyCodexProfileLoads(
  profile: string,
  probe: CodexProfileProbe,
  timeoutMs: number = DEFAULT_CODEX_PROFILE_PROBE_TIMEOUT_MS,
  codexHome: string,
): Promise<CodexProfileProbeResult> {
  const outcome = await probe(profile, timeoutMs);
  return interpretCodexProfileLoadOutcome(profile, outcome, codexHome);
}
