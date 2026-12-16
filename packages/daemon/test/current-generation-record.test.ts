// OPR.0.5.9.13 — no name-keyed pointer or transcript recency signal is occupant identity. Resolve
// the canonical current generation through its binding and verified pane/process instead.

import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  paneClaudeSessionIdArgument,
  resolveIdentityVerifiedClaudeRecord,
  resolveIdentityVerifiedCodexRecord,
  resolveIdentityVerifiedCodexThread,
  resolveLiveCodexThreadId,
  type CodexOccupantRecordInput,
  type ProcessRow,
} from "../src/domain/model-divergence/current-generation-record.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

describe("resolveIdentityVerifiedClaudeRecord — canonical occupant identity", () => {
  const canonicalId = "f16594c5-179a-4be7-bf5e-fd759b2b87a3";
  const reserveId = "9e1ac0df-505a-4050-857b-a494b46dabc6";
  const bootAt = "2026-09-04T02:00:00.000Z";
  const canonicalSession = mintSessionName("orch-advisor@v-openrig-build");
  const processes: ProcessRow[] = [
    { pid: 10, ppid: 1, command: "-zsh" },
    { pid: 20, ppid: 10, command: `claude --model claude-fable-5-1 --resume ${canonicalId} --name ${canonicalSession}` },
    { pid: 30, ppid: 1, command: "-zsh" },
    { pid: 40, ppid: 30, command: `claude --model claude-fable-5 --resume ${reserveId} --name ${canonicalSession}` },
  ];

  function input(transcriptPath: string) {
    return {
      sessionName: canonicalSession,
      generation: "generation-current",
      occupantBootAt: bootAt,
      binding: { tmuxSession: canonicalSession, tmuxPane: "%156" },
      identity: {
        verdict: "verified",
        sessionName: canonicalSession,
        observedAt: "2026-09-04T02:30:00.000Z",
        evidence: { registeredPane: "%156", observedPid: 10 },
      },
      sidecar: {
        session_id: canonicalId,
        session_name: canonicalSession,
        transcript_path: transcriptPath,
        sampled_at: "2026-09-04T02:31:00.000Z",
      },
    } as const;
  }

  it("the verified canonical pane wins while the retained alias reserve advances", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openrig-current-occupant-"));
    try {
      const canonicalPath = join(dir, `${canonicalId}.jsonl`);
      const reservePath = join(dir, `${reserveId}.jsonl`);
      writeFileSync(canonicalPath, '{"model":"claude-fable-5-1"}\n');
      writeFileSync(reservePath, '{"model":"claude-opus-5"}\n');
      utimesSync(canonicalPath, new Date("2026-09-04T02:20:00Z"), new Date("2026-09-04T02:20:00Z"));
      utimesSync(reservePath, new Date("2026-09-04T02:40:00Z"), new Date("2026-09-04T02:40:00Z"));

      const base = input(reservePath);
      const out = await resolveIdentityVerifiedClaudeRecord(
        {
          ...base,
          sidecar: {
            ...base.sidecar,
            session_id: reserveId,
            occupant_generation: "generation-retained-predecessor",
          },
        },
        {
          getPanePid: (target) => Promise.resolve(target === "%156" ? 10 : null),
          listProcesses: () => Promise.resolve(processes),
        },
        (path) => { try { return statSync(path).isFile(); } catch { return false; } },
      );

      expect(out).toEqual({
        ok: true,
        id: canonicalId,
        path: canonicalPath,
        source: "verified-pane-argument",
      });
      expect(statSync(reservePath).mtimeMs).toBeGreaterThan(statSync(canonicalPath).mtimeMs);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("missing, stale, changed, or ambiguous pane identity is explicit and never transcript-recency-selected", async () => {
    const readable = () => true;
    const base = input(`/tmp/${canonicalId}.jsonl`);
    const cases = [
      { value: { ...base, generation: null }, reason: "occupant generation is unknown" },
      { value: { ...base, identity: null }, reason: "no verified pane identity" },
      { value: { ...base, identity: { ...base.identity, observedAt: "2026-09-04T01:59:59.000Z" } }, reason: "predates occupant generation" },
      { value: { ...base, identity: { ...base.identity, evidence: { ...base.identity.evidence, registeredPane: "%6" } } }, reason: "registered pane does not match" },
    ];
    for (const testCase of cases) {
      const out = await resolveIdentityVerifiedClaudeRecord(testCase.value, {
        getPanePid: () => Promise.resolve(10),
        listProcesses: () => Promise.resolve(processes),
      }, readable);
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.reason).toContain(testCase.reason);
    }

    const changed = await resolveIdentityVerifiedClaudeRecord(base, {
      getPanePid: () => Promise.resolve(999),
      listProcesses: () => Promise.resolve(processes),
    }, readable);
    expect(!changed.ok && changed.reason).toContain("changed since identity verification");
    expect(!changed.ok && changed.reason).toBe("registered pane pid changed since identity verification (10 -> 999)");

    const malformed = input(`/tmp/${canonicalId}.jsonl`);
    Reflect.set(malformed.identity.evidence, "observedPid", { unexpected: "not a pid" });
    const malformedResult = await resolveIdentityVerifiedClaudeRecord(malformed, {
      getPanePid: () => Promise.resolve(999),
      listProcesses: () => Promise.resolve(processes),
    }, readable);
    expect(malformedResult).toEqual({ ok: false, reason: "registered pane pid changed since identity verification; pid details unavailable" });

    const livePane = { pid: 999 };
    Reflect.set(livePane, "pid", { unexpected: "not a pid" });
    const malformedLive = await resolveIdentityVerifiedClaudeRecord(base, {
      getPanePid: () => Promise.resolve(livePane.pid),
      listProcesses: () => Promise.resolve(processes),
    }, readable);
    expect(malformedLive).toEqual({ ok: false, reason: "registered pane pid changed since identity verification; pid details unavailable" });

    const ambiguous = await resolveIdentityVerifiedClaudeRecord(base, {
      getPanePid: () => Promise.resolve(10),
      listProcesses: () => Promise.resolve([...processes, {
        pid: 21,
        ppid: 10,
        command: "claude --resume 11111111-1111-4111-8111-111111111111",
      }]),
    }, readable);
    expect(!ambiguous.ok && ambiguous.reason).toContain("multiple claude session ids");
  });

  it("a generation-stamped sidecar may name a provider rollover inside the verified occupant", async () => {
    const rolledId = "22222222-2222-4222-8222-222222222222";
    const base = input(`/tmp/${rolledId}.jsonl`);
    const out = await resolveIdentityVerifiedClaudeRecord({
      ...base,
      sidecar: { ...base.sidecar, session_id: rolledId, occupant_generation: "generation-current" },
    }, {
      getPanePid: () => Promise.resolve(10),
      listProcesses: () => Promise.resolve(processes),
    }, () => true);
    expect(out).toMatchObject({ ok: true, id: rolledId, source: "generation-sidecar" });
  });
});

const TABLE: ProcessRow[] = [
  { pid: 10, ppid: 1, command: "-zsh" },
  { pid: 20, ppid: 10, command: "claude --permission-mode acceptEdits --session-id daaeb7b4-841b-45cb-8a33-b062e0ce8296 --name dev-planner@r" },
  { pid: 30, ppid: 10, command: "/usr/local/bin/codex --yolo resume 019f6343-aaaa-bbbb-cccc-ddddeeeeffff" },
  { pid: 40, ppid: 20, command: "node some-child" },
];

const deps = {
  getPanePid: () => Promise.resolve(10),
  listProcesses: () => Promise.resolve(TABLE),
  readThreadIdByPid: (pid: number) => (pid === 30 ? "thread-live-123" : undefined),
};

describe("paneClaudeSessionIdArgument (a CANDIDATE source, never the answer alone)", () => {
  it("reads the launch-argument session uuid (the specimen shape)", async () => {
    const out = await paneClaudeSessionIdArgument("dev-planner@r", deps);
    expect(out).toEqual({ ok: true, id: "daaeb7b4-841b-45cb-8a33-b062e0ce8296" });
  });

  it("no pane pid / no claude process / no id argument each yield a NAMED reason, never a silent null", async () => {
    const none = await paneClaudeSessionIdArgument("s", { ...deps, getPanePid: () => Promise.resolve(null) });
    expect(!none.ok && none.reason).toContain("no live pane pid");
    const noClaude = await paneClaudeSessionIdArgument("s", { ...deps, listProcesses: () => Promise.resolve([{ pid: 10, ppid: 1, command: "-zsh" }]) });
    expect(!noClaude.ok && noClaude.reason).toContain("no claude process");
    const noArg = await paneClaudeSessionIdArgument("s", { ...deps, listProcesses: () => Promise.resolve([{ pid: 20, ppid: 10, command: "claude --name x" }, { pid: 10, ppid: 1, command: "-zsh" }]) });
    expect(!noArg.ok && noArg.reason).toContain("no --session-id/--resume argument");
  });
});

describe("resolveLiveCodexThreadId", () => {
  it("joins through the live codex pid's logs, bypassing any stored token", async () => {
    const out = await resolveLiveCodexThreadId("s", deps);
    expect(out).toEqual({ ok: true, id: "thread-live-123" });
  });

  it("a codex process whose logs yield nothing is a NAMED reason", async () => {
    const out = await resolveLiveCodexThreadId("s", { ...deps, readThreadIdByPid: () => undefined });
    expect(!out.ok && out.reason).toContain("yielded no thread id");
  });
});

describe("resolveIdentityVerifiedCodexThread / resolveIdentityVerifiedCodexRecord (workspaces-43k2.59 F412)", () => {
  const seat = mintSessionName("cx@r");
  const UNVERIFIED = "No verified current occupant/pane binding for 'cx@r'.";
  const PID_DRIFT = "The bound pane for 'cx@r' no longer matches its verified occupant.";
  const CHANGED = "The occupant binding changed while resolving 'cx@r'.";
  // boot_at is a zone-less SQLite UTC stamp; the identity is observed a minute after it.
  const input: CodexOccupantRecordInput = {
    sessionName: seat,
    generation: "gen-1",
    occupantBootAt: "2026-12-14 03:00:00",
    binding: { tmuxSession: seat, tmuxPane: "%7" },
    identity: { verdict: "verified", sessionName: "cx@r", observedAt: "2026-12-14T03:01:00.000Z", evidence: { registeredPane: "%7", observedPid: 10 } },
  };
  const now = { generation: () => "gen-1", pane: () => "%7" };

  it("answers the live thread of a verified occupant on its canonical pane, and its rollout read for that thread and seat", async () => {
    expect(await resolveIdentityVerifiedCodexThread(input, deps, now)).toEqual({ ok: true, id: "thread-live-123" });
    const rolloutOf = vi.fn(() => "/rollout.jsonl");
    expect(await resolveIdentityVerifiedCodexRecord(input, deps, now, rolloutOf,
      () => ({ kind: "readable", text: '{"type":"session_meta","payload":{"id":"thread-live-123"}}\n' }))).toEqual({ ok: true, id: "thread-live-123", path: "/rollout.jsonl" });
    expect(rolloutOf).toHaveBeenCalledWith("thread-live-123", seat);
  });

  it.each([
    ["no current occupant generation", { generation: null }],
    ["an unknown occupant boot time", { occupantBootAt: null }],
    ["no binding", { binding: null }],
    ["a binding with no pane", { binding: { tmuxSession: seat, tmuxPane: null } }],
    ["a binding for another session", { binding: { tmuxSession: mintSessionName("other@r"), tmuxPane: "%7" } }],
    ["no identity", { identity: null }],
    ["an identity that is not verified", { identity: { ...must(input.identity), verdict: "mismatch" } }],
    ["an identity for another session", { identity: { ...must(input.identity), sessionName: "other@r" } }],
    ["an identity for another pane", { identity: { ...must(input.identity), evidence: { registeredPane: "%8", observedPid: 10 } } }],
    ["an identity observed before the occupant booted", { identity: { ...must(input.identity), observedAt: "2026-12-14T02:59:00.000Z" } }],
    ["an identity with an unreadable observation time", { identity: { ...must(input.identity), observedAt: "not a time" } }],
  ] as const)("refuses %s, and never reads the pane", async (_label, change) => {
    const getPanePid = vi.fn(() => Promise.resolve(10));
    expect(await resolveIdentityVerifiedCodexThread({ ...input, ...change }, { ...deps, getPanePid }, now)).toEqual({ ok: false, reason: UNVERIFIED });
    expect(getPanePid).not.toHaveBeenCalled();
  });

  it("an identity observed exactly at boot is accepted (the bound is inclusive)", async () => {
    const atBoot = { ...input, identity: { ...must(input.identity), observedAt: "2026-12-14T03:00:00.000Z" } };
    expect(await resolveIdentityVerifiedCodexThread(atBoot, deps, now)).toEqual({ ok: true, id: "thread-live-123" });
  });

  it("refuses a pane with no live pid, or one whose pid is not the identity's", async () => {
    expect(await resolveIdentityVerifiedCodexThread(input, { ...deps, getPanePid: () => Promise.resolve(null) }, now)).toEqual({ ok: false, reason: PID_DRIFT });
    expect(await resolveIdentityVerifiedCodexThread(input, { ...deps, getPanePid: () => Promise.resolve(11) }, now)).toEqual({ ok: false, reason: PID_DRIFT });
  });

  it("joins the live thread through the canonical pane, never the session name", async () => {
    const getPanePid = vi.fn(() => Promise.resolve(10));
    await resolveIdentityVerifiedCodexThread(input, { ...deps, getPanePid }, now);
    expect(getPanePid.mock.calls.map((call: unknown[]) => call[0])).toEqual(["%7", "%7"]);
  });

  it("no live thread passes its own reason through and reads no rollout", async () => {
    const rolloutOf = vi.fn(() => "/rollout.jsonl");
    const out = await resolveIdentityVerifiedCodexRecord(input, { ...deps, readThreadIdByPid: () => undefined }, now, rolloutOf,
      () => ({ kind: "unreadable", detail: "missing" }));
    // The reason names the bound pane, as the generation-record route's 409 message always has (it is passed through verbatim).
    expect(out).toEqual({ ok: false, reason: "live codex process under %7 yielded no thread id from its logs" });
    expect(rolloutOf).not.toHaveBeenCalled();
  });

  it("refuses when the occupant, the binding or the pane pid changed while resolving", async () => {
    expect(await resolveIdentityVerifiedCodexThread(input, deps, { ...now, generation: () => "gen-2" })).toEqual({ ok: false, reason: CHANGED });
    expect(await resolveIdentityVerifiedCodexThread(input, deps, { ...now, pane: () => "%9" })).toEqual({ ok: false, reason: CHANGED });
    let calls = 0;
    const drifting = () => Promise.resolve(++calls === 1 ? 10 : 12);
    expect(await resolveIdentityVerifiedCodexThread(input, { ...deps, getPanePid: drifting }, now)).toEqual({ ok: false, reason: CHANGED });
  });

  it("a verified thread with no readable rollout is a NAMED no-answer", async () => {
    expect(await resolveIdentityVerifiedCodexRecord(input, deps, now, () => null,
      () => ({ kind: "unreadable", detail: "missing" }))).toEqual({ ok: false, reason: "live thread thread-l… has no readable rollout" });
  });

  it("refuses a rollout whose session_meta names a predecessor thread", async () => {
    const result = await resolveIdentityVerifiedCodexRecord(input, deps, now, () => "/rollout.jsonl",
      () => ({ kind: "readable", text: '{"type":"session_meta","payload":{"id":"predecessor"}}\n' }));
    expect(result).toEqual({ ok: false, reason: "The rollout header does not identify current thread 'thread-live-123'.", code: "record_identity_mismatch" });
  });

  it("refuses another record type even when it names the current thread", async () => {
    const result = await resolveIdentityVerifiedCodexRecord(input, deps, now, () => "/rollout.jsonl",
      () => ({ kind: "readable", text: '{"type":"turn_context","payload":{"id":"thread-live-123"}}\n' }));
    expect(result).toEqual({ ok: false, reason: "The rollout header does not identify current thread 'thread-live-123'.", code: "record_identity_mismatch" });
  });

  it("keeps an unreadable rollout distinct from a mismatched session_meta", async () => {
    const result = await resolveIdentityVerifiedCodexRecord(input, deps, now, () => "/missing.jsonl",
      () => ({ kind: "unreadable", detail: "ENOENT" }));
    expect(result).toEqual({ ok: false, reason: "Generation record for 'cx@r' is unreadable: ENOENT", code: "record_unreadable" });
  });
});

describe("resolveIdentityVerifiedClaudeRecord — occupant boot_at is a SQLite UTC stamp", () => {
  it("accepts an identity verified after boot on a non-UTC host", async () => {
    // occupant_tenures.boot_at comes from datetime('now'): UTC with no zone marker. Read as local
    // time on a UTC-7 host it lands 7h late, so a fresh identity looked like it predated the boot.
    const originalTz = process.env["TZ"];
    process.env["TZ"] = "America/Los_Angeles";
    try {
      const sessionId = "f16594c5-179a-4be7-bf5e-fd759b2b87a3";
      const out = await resolveIdentityVerifiedClaudeRecord(
        {
          sessionName: mintSessionName("seat@rig"),
          generation: "generation-current",
          occupantBootAt: "2026-09-04 02:00:00",
          binding: { tmuxSession: mintSessionName("seat@rig"), tmuxPane: "%1" },
          identity: {
            verdict: "verified",
            sessionName: "seat@rig",
            observedAt: "2026-09-04T02:30:00.000Z",
            evidence: { registeredPane: "%1", observedPid: 10 },
          },
          sidecar: {
            session_id: sessionId,
            session_name: "seat@rig",
            transcript_path: `/transcripts/${sessionId}.jsonl`,
            sampled_at: "2026-09-04T02:31:00.000Z",
            occupant_generation: "generation-current",
          },
        },
        {
          getPanePid: () => Promise.resolve(10),
          listProcesses: () => Promise.resolve([
            { pid: 10, ppid: 1, command: "-zsh" },
            { pid: 20, ppid: 10, command: `claude --resume ${sessionId}` },
          ]),
        },
        () => true,
      );
      expect(out).toMatchObject({ ok: true, id: sessionId, source: "generation-sidecar" });
    } finally {
      if (originalTz === undefined) delete process.env["TZ"];
      else process.env["TZ"] = originalTz;
    }
  });
});
