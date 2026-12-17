// workspaces-pocg.37: RED->GREEN tests for provider bounded-context architecture debt:
//   - F611 (HEX-003): agy-resume uses domain shell classifier + classifyLaunchFailurePane("agy", pane)
//   - F613 (HEX-003): Codex hc floor (0.166.0) & eligibility verdict live in domain/provider/codex/codex-hc-floor.ts
//   - F616 (HEX-003): Pi charge finality decided by domain decideChargeTransition (unavailable->unavailable is unchanged)
//   - F620 (HEX-003, Q606): Pi credential launch gate & link refusal live in domain/provider/pi/ (shaped after Codex seatLinkRefusal)
import { describe, expect, it, vi } from "vitest";
import { AgyResumeAdapter } from "../src/adapters/agy-resume.js";
import { SqlitePiUsage } from "../src/adapters/sqlite-pi-usage.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import {
  CODEX_MINIMUM_VERSION,
  checkCodexVersion,
  codexHcEligibility,
  codexHcLaunchRefusal,
} from "../src/domain/provider/codex/codex-hc-floor.js";
import { classifyAgyShellExit } from "../src/domain/provider/agy/agy-pane-patterns.js";
import {
  credentialTaint,
  judgeChargeProvenance,
  piCredentialEvidenceWith,
  piCredentialLaunchGate,
  piCredentialSourceWith,
} from "../src/domain/provider/pi/pi-credential-gate.js";
import {
  piSeatCredentialRefusalWith,
  planAndLinkPiOperatorLogin,
  type PiOperatorLoginPort,
} from "../src/domain/provider/pi/pi-operator-login.js";
import {
  decideChargeTransition,
  piLedgerChargeOf,
  piLedgerFactOf,
} from "../src/domain/provider/pi/pi-usage-ledger.js";
import { instantOf } from "../src/domain/time-values.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { parseInstant } from "../src/domain/time-values.js";
import type { AgyTmuxSurface } from "../src/adapters/agy-runtime-adapter.js";
import { stubOf } from "./helpers/tmux-stub.js";

function makeOperatorPort(overrides: Partial<PiOperatorLoginPort> = {}): PiOperatorLoginPort {
  return {
    entryAt: () => ({ kind: "directory" }),
    seatEntry: () => ({ kind: "absent" }),
    realPath: (p) => ({ ok: true, path: p }),
    targetFacts: () => ({ kind: "file" }),
    readLink: () => ({ ok: false, reason: "missing" }),
    readSeatStub: () => ({ ok: false, problem: "missing", message: "missing" }),
    inspectCredential: () => ({ ok: true }),
    createSymlink: () => ({ ok: true }),
    rename: () => ({ ok: true }),
    unlink: () => { return; },
    nextTempSuffix: () => "stub-tmp",
    ...overrides,
  };
}

describe("workspaces-pocg.37: provider bounded-context debt (F611, F613, F616, F620)", () => {
  it("F611: agy resume against 'command not found: agy' (on dash) gives binary_not_found within one poll", async () => {
    expect(classifyAgyShellExit("dash: 1: agy: not found").diagnosis?.code).toBe("binary_not_found");
    expect(classifyAgyShellExit("comment: agy: command not found").diagnosis).toBeNull();

    const files: Map<string, string> = new Map();
    const dirs: Set<string> = new Set(["/state/agy"]);
    const fsOps = {
      exists: (p: string) => files.has(p) || dirs.has(p),
      mkdirp: (p: string) => {
        let cur = p;
        while (cur.length > 1 && !dirs.has(cur)) {
          dirs.add(cur);
          cur = cur.slice(0, cur.lastIndexOf("/")) || "/";
        }
      },
      writeFile: (p: string, c: string) => { files.set(p, c); },
      readFile: (p: string) => {
        const v = files.get(p);
        if (v === undefined) throw new Error(`ENOENT: ${p}`);
        return v;
      },
      realpath: (p: string) => p,
      lstat: (p: string) => (files.has(p) ? "file" as const : dirs.has(p) ? "directory" as const : null),
      readdir: () => [] as string[],
    };
    const capturePaneContent = vi.fn(() => Promise.resolve("dash: 1: agy: not found\n$ "));
    const tmux = stubOf<AgyTmuxSurface>({
      sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
      getPaneCommand: vi.fn(() => Promise.resolve("dash")),
      capturePaneContent,
    });

    const adapter = new AgyResumeAdapter(
      tmux,
      fsOps,
      { stateRoot: "/state/agy", statusHookPath: "/hook.mjs" },
      {
        pollMs: 1,
        maxWaitMs: 20,
        sleep: () => Promise.resolve(),
        newLaunchId: () => "launch-f611",
        operatorGeminiConfigDir: "/nonexistent-operator-gemini",
      },
    );

    const res = await adapter.resume(
      mintSessionName("dev-agy@r"),
      "agy_id",
      "12345678-1234-4234-8234-1234567890ab",
      "/work",
    );

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("attention_required");
      expect(res.message).toContain("[cause=binary_not_found]");
      expect(res.message).toContain("[check=process_at_shell]");
      expect(res.message).not.toContain("dash: 1: agy: not found");
    }
    // Must fast-fail within ONE poll (no burning remaining readiness polls on binary_not_found).
    expect(capturePaneContent).toHaveBeenCalledTimes(1);
  });

  it("F613: domain codexHcEligibility('0.165.9') is refused, '0.166.0' passes, and floor lives in domain/provider/codex", () => {
    expect(CODEX_MINIMUM_VERSION).toBe("0.166.0");

    const oldVer = codexHcEligibility("0.165.9");
    expect(oldVer.ok).toBe(false);
    if (!oldVer.ok) {
      expect(oldVer.reason).toContain("0.166.0");
      expect(oldVer.check).toEqual({ kind: "too_old", version: "0.165.9", minimum: "0.166.0" });
    }

    const okVer = codexHcEligibility("0.166.0");
    expect(okVer).toEqual({ ok: true, version: "0.166.0" });

    expect(codexHcEligibility("not-a-version").ok).toBe(false);
    expect(codexHcEligibility("0.166.0", { kind: "legacy" }).ok).toBe(false);
    expect(checkCodexVersion("codex-cli 0.165.9").kind).toBe("too_old");
    expect(checkCodexVersion("codex-cli 0.166.0").kind).toBe("ok");
    expect(codexHcLaunchRefusal({ kind: "ok", version: "0.166.0" }, { kind: "supported" })).toBeNull();
  });

  it("F616: unavailable reason A then unavailable reason B gives unchanged: 1 and keeps reason A (via domain decideChargeTransition)", () => {
    // Domain transition table.
    expect(
      decideChargeTransition(
        { entryResponseId: undefined, existing: null },
        { generationId: "gen-1", status: "charged", reason: null },
      ),
    ).toEqual({ kind: "refuse", acknowledged: false });
    expect(
      decideChargeTransition(
        { entryResponseId: "gen-other", existing: null },
        { generationId: "gen-1", status: "charged", reason: null },
      ),
    ).toEqual({ kind: "refuse", acknowledged: false });
    expect(
      decideChargeTransition(
        { entryResponseId: "gen-1", existing: null },
        { generationId: "gen-1", status: "unavailable", reason: "reason A" },
      ),
    ).toEqual({ kind: "insert", acknowledged: true });
    expect(
      decideChargeTransition(
        { entryResponseId: "gen-1", existing: { status: "unavailable", reason: "reason A" } },
        { generationId: "gen-1", status: "unavailable", reason: "reason B" },
      ),
    ).toEqual({ kind: "unchanged", acknowledged: true });
    expect(
      decideChargeTransition(
        { entryResponseId: "gen-1", existing: { status: "unavailable", reason: "reason A" } },
        { generationId: "gen-1", status: "charged", reason: null },
      ),
    ).toEqual({ kind: "update", acknowledged: true });
    expect(
      decideChargeTransition(
        { entryResponseId: "gen-1", existing: { status: "charged", reason: null } },
        { generationId: "gen-1", status: "unavailable", reason: "reason B" },
      ),
    ).toEqual({ kind: "unchanged", acknowledged: true });

    // End-to-end through SqlitePiUsage.recordCharges.
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const usage = new SqlitePiUsage(db);
      const seat = mintSessionName("dev-pi@demo");
      const fact = piLedgerFactOf({
        entryId: "e-1",
        parentEntryId: null,
        entryTimestamp: "2026-12-15T10:00:00.000Z",
        kind: "assistant",
        usageCategory: null,
        provider: "openrouter",
        model: "anthropic/claude-sonnet-4",
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        costTotal: 0.001,
        stopReason: "stop",
        api: "openai-completions",
        responseId: "gen-1",
        origin: "own",
      });
      usage.record(
        { seatSession: seat, nodeId: null, generation: null, piSessionId: "pi-sess-1", facts: [fact] },
        parseInstant("2026-12-15T10:00:01.000Z"),
      );

      const baseCharge = {
        entryId: "e-1",
        generationId: "gen-1",
        status: "unavailable" as const,
        totalCostUsd: null,
        upstreamInferenceCostUsd: null,
        cacheDiscountUsd: null,
        isByok: null,
        providerName: null,
        model: null,
        apiType: null,
        workspaceId: null,
        generationCreatedAt: null,
        credentialSource: "OPENROUTER_API_KEY",
      };
      const first = usage.recordCharges(
        { seatSession: seat, piSessionId: "pi-sess-1", charges: [piLedgerChargeOf({ ...baseCharge, reason: "reason A" })] },
        parseInstant("2026-12-15T10:00:02.000Z"),
      );
      expect(first).toEqual({ stored: 1, unchanged: 0, refused: 0, acknowledged: ["e-1"] });

      const replay = usage.recordCharges(
        { seatSession: seat, piSessionId: "pi-sess-1", charges: [piLedgerChargeOf({ ...baseCharge, reason: "reason B" })] },
        parseInstant("2026-12-15T10:00:05.000Z"),
      );
      expect(replay).toEqual({ stored: 0, unchanged: 1, refused: 0, acknowledged: ["e-1"] });

      const row = db
        .prepare("SELECT status, reason, recorded_at FROM pi_usage_charges WHERE pi_session_id = 'pi-sess-1' AND entry_id = 'e-1'")
        .get() as { status: string; reason: string; recorded_at: string };
      expect(row).toEqual({ status: "unavailable", reason: "reason A", recorded_at: "2026-12-15T10:00:02.000Z" });
    } finally {
      db.close();
    }
  });

  it("F620: pure domain Pi credential launch gate and link refusal mirror Codex seatLinkRefusal without node:fs or errno", () => {
    // 1. Credential source & fail-closed launch gate over domain metadata reader.
    const noAuthSource = piCredentialSourceWith({
      model: "openrouter/anthropic/claude-sonnet-4",
      agentDir: "/state/seats/s1/agent",
      env: {},
      readMetadata: () => ({ kind: "absent" }),
    });
    expect(noAuthSource).toEqual({ kind: "none", provider: "openrouter", envVar: "OPENROUTER_API_KEY" });
    expect(piCredentialLaunchGate(noAuthSource, "none", "/state/seats/s1/agent", {}, () => "1.8.0").action).toBe("refuse");
    expect(piCredentialLaunchGate(noAuthSource, "present", "/state/seats/s1/agent", {}, () => "1.8.0").action).toBe("exempt");
    expect(piCredentialLaunchGate(noAuthSource, "none", "/state/seats/s1/agent", {}, () => "2.0.0").action).toBe("exempt");

    const apiKeySource = piCredentialSourceWith({
      model: "openrouter/anthropic/claude-sonnet-4",
      agentDir: "/state/seats/s1/agent",
      env: {},
      readMetadata: (file) =>
        file.endsWith("auth.json")
          ? { kind: "read", content: JSON.stringify({ openrouter: { type: "api_key", key: "k" } }) }
          : { kind: "absent" },
    });
    expect(apiKeySource).toEqual({ kind: "stored-key", provider: "openrouter" });
    expect(piCredentialLaunchGate(apiKeySource, "none", "/state/seats/s1/agent", {}, () => "1.8.0").action).toBe("proceed");

    // 2. Evidence, sticky taint, and provenance over pure domain reader.
    const cleanEvidence = piCredentialEvidenceWith({
      agentDir: "/state/seats/s1/agent",
      cwd: "/work",
      env: { OPENROUTER_API_KEY: "k" },
      clock: { now: () => instantOf(new Date(1_700_000_000_000)) },
      statId: () => "absent",
      listDir: () => [],
      readMetadata: () => ({ kind: "absent" }),
    });
    expect(credentialTaint(cleanEvidence)).toBeNull();
    expect(judgeChargeProvenance(cleanEvidence, cleanEvidence, new Date(1_700_000_005_000).toISOString()).ok).toBe(true);

    // 3. Operator-login linking & refusal rules (pure port, zero fs.Stats/errno).
    const unsetConflict = planAndLinkPiOperatorLogin({
      stateRoot: "/state",
      agentDir: "/state/seats/s1/agent",
      sessionName: "s1@r",
      operatorDir: undefined,
      linkModels: true,
      port: makeOperatorPort(),
    });
    expect(unsetConflict.ok).toBe(false);
    if (!unsetConflict.ok) expect(unsetConflict.error).toContain("pi.operator_login_dir");

    const insideStateRefusal = planAndLinkPiOperatorLogin({
      stateRoot: "/state",
      agentDir: "/state/seats/s1/agent",
      sessionName: "s1@r",
      operatorDir: "/op",
      linkModels: false,
      port: makeOperatorPort({
        realPath: (p) => ({ ok: true, path: p.startsWith("/op") ? "/state/seats/other/auth.json" : p }),
      }),
    });
    expect(insideStateRefusal.ok).toBe(false);
    if (!insideStateRefusal.ok) expect(insideStateRefusal.error).toContain("inside the Pi state root");

    const symlinkAgentRefusal = planAndLinkPiOperatorLogin({
      stateRoot: "/state",
      agentDir: "/state/seats/s1/agent",
      sessionName: "s1@r",
      operatorDir: "/op",
      linkModels: false,
      port: makeOperatorPort({
        entryAt: (p) => (p.endsWith("/agent") ? { kind: "symlink" } : { kind: "directory" }),
      }),
    });
    expect(symlinkAgentRefusal.ok).toBe(false);
    if (!symlinkAgentRefusal.ok) expect(symlinkAgentRefusal.error).toContain("is a symlink");

    const happyLink = planAndLinkPiOperatorLogin({
      stateRoot: "/state",
      agentDir: "/state/seats/s1/agent",
      sessionName: "s1@r",
      operatorDir: "/op",
      linkModels: false,
      port: makeOperatorPort(),
    });
    expect(happyLink.ok).toBe(true);

    // 4. Seat credential refusal mirroring Codex seatLinkRefusal table.
    expect(
      piSeatCredentialRefusalWith("/state/seats/s1/agent", "/op", () => ({
        ok: false,
        problem: "missing",
        message: "missing",
      })),
    ).toBeNull();

    const unexpectedTarget = piSeatCredentialRefusalWith("/state/seats/s1/agent", "/op", () => ({
      ok: false,
      problem: "unexpected_link_target",
      message: "/state/seats/s1/agent/auth.json points outside /op",
    }));
    expect(unexpectedTarget).toContain("seat credential file:");
  });
});
