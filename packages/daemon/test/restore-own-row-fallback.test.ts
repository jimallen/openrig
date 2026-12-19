import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { SqliteSeatStartupRecords } from "../src/adapters/sqlite-seat-startup-records.js";
// OF-36 / N-C3 / OF-41 / OF-39: a seat's own saved startup context (node_startup_context) that restore cannot use: not
// JSON, JSON of the wrong shape, or naming another runtime than the seat's. Restore treats every such row as unreadable:
// a seat it starts fresh replays the newest snapshot copy of its startup context that IS readable (a snapshot taken
// before the break), and saves it as the seat's new context; when no snapshot holds one, restore refuses before it
// starts anything. restore-check (and the plan) ask the same functions, so the check is red exactly when restore does
// not come up cleanly, and it prints restore's own refusal.
//
// Production consequence these rows protect (measured at c99782ac): `rig down` copies a broken row verbatim into its
// auto-pre-down snapshot, so `rig up --existing` replayed the damage (D5): 4 of the 15 shapes ended the whole restore
// with a raw TypeError (restore_error), 4 failed the seat after its launch with the session left in place, and the
// other 7 came back "fresh-primed" with the row still malformed. A not-JSON row ended every restore() (N-C3: the
// pre-restore capture threw). restore-check said green for a listed seat (OF-41) and for an own row naming another
// runtime (OF-39).
//
// Deployed entrypoint: startup.ts constructs RestoreOrchestrator; routes/up.ts and routes/restore-check.ts build restore
// and the check from fresh-seat-restore-decision.ts / own-startup-replay.ts, the modules exercised here.
import fs from "node:fs";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRestoreHarness, type RestoreHarness } from "./helpers/restore-fresh-harness.js";
import { createRestoreCheckService } from "../src/routes/restore-check.js";
import { parseStartupFrom, readStoredStartupContext } from "../src/domain/seat-startup-source.js";
import type { StartupFrom } from "../src/domain/seat-startup-source.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { must } from "./helpers/must.js";

type Outcome = "ok" | "seat-refused" | "pre-restore-refused" | "failed-after-launch" | "restore-ended" | "awaiting" | "attention";

const SEAT = "dev.impl";

// The 15 JSON-but-wrong-shape rows of the N-C4 agreement table, plus the not-JSON rows (N-C3) and the two runtime rows
// (OF-39). `[column, value]`.
const SHAPES: [string, string, string][] = [
  ["files is not a list", "resolved_files_json", "{}"],
  ["files is a string", "resolved_files_json", '"str"'],
  ["files is null", "resolved_files_json", "null"],
  ["files has a null member", "resolved_files_json", "[null]"],
  ["files has a member with no path", "resolved_files_json", '[{"path":"x"}]'],
  ["files has a number member", "resolved_files_json", "[1]"],
  ["files has an array member", "resolved_files_json", "[[]]"],
  ["projection is not a list", "projection_entries_json", "{}"],
  ["projection has a null member", "projection_entries_json", "[null]"],
  ["projection has a number member", "projection_entries_json", "[1]"],
  ["projection has a member of the wrong shape", "projection_entries_json", '[{"category":"memory"}]'],
  ["actions is not a list", "startup_actions_json", "{}"],
  ["actions is null", "startup_actions_json", "null"],
  ["actions has a number member", "startup_actions_json", "[1]"],
  ["actions has an empty-object member", "startup_actions_json", "[{}]"],
];
const NOT_JSON: [string, string, string][] = [
  ["files is not JSON", "resolved_files_json", "{not json"],
  ["projection is not JSON", "projection_entries_json", "not json"],
  ["actions is not JSON", "startup_actions_json", "["],
  ["files is the empty string", "resolved_files_json", ""],
];
const RUNTIME: [string, string, string][] = [
  ["runtime names another runtime", "runtime", "codex"],
  ["runtime is blank", "runtime", ""],
];

describe("a seat's own saved startup context that restore cannot use (OF-36)", () => {
  let h: RestoreHarness;
  afterEach(() => { h.cleanup(); });

  const exists = (p: string) => fs.existsSync(p);
  const setCol = (nodeId: string, col: string, value: string) => h.db.prepare(`UPDATE node_startup_context SET ${col} = ? WHERE node_id = ?`).run(value, nodeId);
  const policyFresh = (nodeId: string) => h.db.prepare("UPDATE sessions SET restore_policy = 'checkpoint_only' WHERE node_id = ?").run(nodeId);
  interface SnapshotContextBlob {
    nodeStartupContext?: Record<string, { resolvedStartupFiles: unknown }>;
  }
  const copyOf = (snapshotId: string) => {
    const data = JSON.parse((h.db.prepare("SELECT data FROM snapshots WHERE id = ?").get(snapshotId) as { data: string }).data) as SnapshotContextBlob;
    return Object.values(data.nodeStartupContext ?? {})[0] as { resolvedStartupFiles: { absolutePath: string }[] };
  };
  /** What `rig down` writes for the rig as it is now (the teardown's own capture), without tmux in the way. */
  const downCapture = (rigId: string) => h.snapshotCapture.captureSnapshot(mintRigId(rigId), "auto-pre-down").id;
  const tmuxSessions = async () => (await h.tmux.listSessions()).map((s) => s.name);

  async function runCheck(opts: { listed: boolean; startupFrom?: StartupFrom }) {
    const service = createRestoreCheckService(h.rigRepo, new SqliteSessionRecords(h.db), inventoryOver(h.db), h.snapshotRepo, new SqliteRigEventLog(h.db), undefined, { ...testSeatStartupPorts(h.db), runtimeAdapters: { "claude-code": h.adapter }, specReader: h.inst, sessionRecords: new SqliteSessionRecords(h.db) });
    const result = await service.checkWithLiveness({
      rig: "team", noQueue: true, noHooks: true,
      ...(opts.listed ? { freshLogicalIds: [mintLogicalId(SEAT)] } : {}),
      ...(opts.startupFrom ? { startupFrom: opts.startupFrom } : {}),
    });
    const pre = must(result.checks.find((c) => c.check === "rig.team.restore-preconditions"));
    return { status: pre.status, evidence: pre.evidence, remediation: pre.remediation };
  }

  async function runRestore(snapshotId: string, opts: { listed: boolean; startupFrom?: StartupFrom }): Promise<{ outcome: Outcome; text: string; warnings: string[] }> {
    try {
      const out = await h.restore.restore(snapshotId, {
        adapters: { "claude-code": h.adapter }, fsOps: { exists },
        ...(opts.listed ? { freshLogicalIds: [mintLogicalId(SEAT)] } : {}),
        ...(opts.startupFrom ? { startupFrom: opts.startupFrom } : {}),
      });
      if (!out.ok) {
        const blockers = (out.code === "pre_restore_validation_failed" ? out.result.blockers : undefined) ?? [];
        return { outcome: out.code === "restore_error" ? "restore-ended" : "pre-restore-refused", text: blockers.map((b) => b.message).join("; ") || out.message, warnings: [] };
      }
      const node = must(out.result.nodes.find((n) => n.logicalId === SEAT));
      const warnings = out.result.warnings;
      if (node.status === "awaiting-decision") return { outcome: "awaiting", text: node.error ?? "", warnings };
      if (node.status === "attention_required") return { outcome: "attention", text: node.error ?? "", warnings };
      if (node.status !== "failed") return { outcome: "ok", text: "", warnings };
      const refused = /^Fresh start refused: (.*) No session was started\.$/s.exec(node.error ?? "");
      return refused ? { outcome: "seat-refused", text: must(refused[1]), warnings } : { outcome: "failed-after-launch", text: node.error ?? "", warnings };
    } catch (err) {
      return { outcome: "restore-ended", text: (err as Error).message, warnings: [] };
    }
  }

  /** The check is never greener than restore and never redder: red exactly when restore does not come up cleanly. */
  function expectAgreement(check: { status: string; evidence: string }, restore: { outcome: Outcome; text: string }) {
    expect(check.status === "red", `check ${check.status}: ${check.evidence}; restore ${restore.outcome}: ${restore.text}`).toBe(restore.outcome !== "ok");
    if (restore.outcome === "pre-restore-refused" || restore.outcome === "seat-refused") expect(check.evidence).toContain(restore.text);
  }

  // --- a seat restore starts fresh without being listed (a plain `rig up --existing`) ----------------------------------
  // The row breaks after a snapshot that holds a readable copy (S1); `rig down` then copies the broken row (S2) and
  // `rig up --existing` picks S2. Restore must start the seat from S1's copy, and the row must be readable afterwards.
  it.each(SHAPES.map(([name, col, value]) => [name, col, value] as const))(
    "unlisted, an earlier snapshot holds a readable copy: %s -> starts from that copy and heals the row", async (_name, col, value) => {
      h = createRestoreHarness();
      const seat = await h.launchRig();
      policyFresh(seat.nodeId);
      const s1 = await h.down(seat.rigId);
      setCol(seat.nodeId, col, value);
      const s2 = downCapture(seat.rigId);

      const check = await runCheck({ listed: false });
      const restore = await runRestore(s2, { listed: false });

      expect(restore.outcome, restore.text).toBe("ok");
      expectAgreement(check, restore);
      expect(must(h.delivered.at(-1)).map((f) => f.absolutePath)).toEqual(copyOf(s1).resolvedStartupFiles.map((f) => f.absolutePath));
      expect(restore.warnings.join("\n")).toContain(`replays the copy of its startup files saved in snapshot ${s1}`);
      expect(check.evidence).toContain(`replays the copy of its startup files saved in snapshot ${s1}`);
      expect(readStoredStartupContext(new SqliteSeatStartupRecords(h.db), mintNodeId(seat.nodeId), ".").ok, "the seat's own row is readable again").toBe(true);
    });

  // OF-39: the own row names another runtime (or none), the snapshot's copy is the seat's. (A snapshot that copied the
  // wrong runtime stops the seat at restore's earlier runtime gate instead: awaiting-decision, not modelled here.)
  it.each(RUNTIME.map(([name, col, value]) => [name, col, value] as const))(
    "unlisted, own row %s, the snapshot's copy is the seat's runtime -> starts from that copy and heals the row", async (_name, col, value) => {
      h = createRestoreHarness();
      const seat = await h.launchRig();
      policyFresh(seat.nodeId);
      const s1 = await h.down(seat.rigId);
      setCol(seat.nodeId, col, value);

      const check = await runCheck({ listed: false });
      const restore = await runRestore(s1, { listed: false });

      expect(restore.outcome, restore.text).toBe("ok");
      expectAgreement(check, restore);
      expect(must(h.delivered.at(-1)).map((f) => f.absolutePath)).toEqual(copyOf(s1).resolvedStartupFiles.map((f) => f.absolutePath));
      expect(restore.warnings.join("\n")).toContain(`replays the copy of its startup files saved in snapshot ${s1}`);
      expect(readStoredStartupContext(new SqliteSeatStartupRecords(h.db), mintNodeId(seat.nodeId), ".").ok, "the seat's own row is readable again").toBe(true);
      expect((h.db.prepare("SELECT runtime FROM node_startup_context WHERE node_id = ?").get(seat.nodeId) as { runtime: string }).runtime).toBe("claude-code");
    });

  // N-C3: a column that is not JSON. `rig down` cannot copy it, so the earlier snapshot is the one restored.
  it.each(NOT_JSON.map(([name, col, value]) => [name, col, value] as const))(
    "unlisted, not JSON, an earlier snapshot holds a readable copy: %s -> restore() reaches the fallback and heals the row", async (_name, col, value) => {
      h = createRestoreHarness();
      const seat = await h.launchRig();
      policyFresh(seat.nodeId);
      const s1 = await h.down(seat.rigId);
      setCol(seat.nodeId, col, value);

      const check = await runCheck({ listed: false });
      const restore = await runRestore(s1, { listed: false });

      expect(restore.outcome, restore.text).toBe("ok");
      expectAgreement(check, restore);
      expect(must(h.delivered.at(-1)).map((f) => f.absolutePath)).toEqual(copyOf(s1).resolvedStartupFiles.map((f) => f.absolutePath));
      expect(readStoredStartupContext(new SqliteSeatStartupRecords(h.db), mintNodeId(seat.nodeId), ".").ok, "the seat's own row is readable again").toBe(true);
    });

  // No snapshot holds a readable copy: restore refuses before it starts anything, and the check prints the same text.
  it.each([...SHAPES, ...NOT_JSON, ...RUNTIME].map(([name, col, value]) => [name, col, value] as const))(
    "unlisted, no snapshot holds a readable copy: %s -> refused before anything starts, and the check says so", async (_name, col, value) => {
      h = createRestoreHarness();
      const seat = await h.launchRig({ record: false });
      policyFresh(seat.nodeId);
      const s1 = await h.down(seat.rigId);
      // The only snapshot's copy is broken too (as `rig down` copies a broken row).
      const row = h.db.prepare("SELECT data FROM snapshots WHERE id = ?").get(s1) as { data: string };
      const data = JSON.parse(row.data) as SnapshotContextBlob;
      for (const key of Object.keys(data.nodeStartupContext ?? {})) must(must(data.nodeStartupContext)[key]).resolvedStartupFiles = {};
      h.db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), s1);
      setCol(seat.nodeId, col, value);

      const check = await runCheck({ listed: false });
      const restore = await runRestore(s1, { listed: false });

      expect(restore.outcome, restore.text).toBe("pre-restore-refused");
      expect(restore.text).toContain(`${SEAT}: no snapshot of this rig holds a readable copy of its startup files`);
      expect(await tmuxSessions()).toEqual([]);
      expectAgreement(check, restore);
      // This rig records no spec: the remediation must not promise a spec re-read.
      expect(check.remediation).not.toContain("re-reads its spec");
      expect(check.remediation).toContain("repaired outside restore");
    });

  // With a recorded spec, the refusal's way back is the spec re-read of a listed seat (run in the CLI integration test).
  it("unlisted, spec recorded, no snapshot holds a readable copy -> the remediation names the listed spec re-read", async () => {
    h = createRestoreHarness();
    const seat = await h.launchRig();
    policyFresh(seat.nodeId);
    const s1 = await h.down(seat.rigId);
    const row = h.db.prepare("SELECT data FROM snapshots WHERE id = ?").get(s1) as { data: string };
    const data = JSON.parse(row.data) as SnapshotContextBlob;
    for (const key of Object.keys(data.nodeStartupContext ?? {})) must(must(data.nodeStartupContext)[key]).resolvedStartupFiles = {};
    h.db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), s1);
    setCol(seat.nodeId, "resolved_files_json", "{}");

    const check = await runCheck({ listed: false });
    const restore = await runRestore(s1, { listed: false });

    expect(restore.outcome).toBe("pre-restore-refused");
    expectAgreement(check, restore);
    expect(check.remediation).toContain("Start this seat from the rig's recorded spec instead (the spec's current startup files, not the saved ones): rig up 'team' --existing --fresh 'dev.impl'.");
  });

  // OF-107: the same refusal when the recorded spec is refused as untrusted: neither the check nor restore offers the start from
  // that spec (it would be refused); both name the trusted-copy route by rig id, and still agree with each other.
  it("OF-107 unlisted, spec recorded but untrusted, no snapshot holds a readable copy -> the remediation names rig spec-source set, not the spec re-read", async () => {
    h = createRestoreHarness();
    const seat = await h.launchRig();
    policyFresh(seat.nodeId);
    const s1 = await h.down(seat.rigId);
    const row = h.db.prepare("SELECT data FROM snapshots WHERE id = ?").get(s1) as { data: string };
    const data = JSON.parse(row.data) as SnapshotContextBlob;
    for (const key of Object.keys(data.nodeStartupContext ?? {})) must(must(data.nodeStartupContext)[key]).resolvedStartupFiles = {};
    h.db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), s1);
    setCol(seat.nodeId, "resolved_files_json", "{}");
    // No trusted root: the recorded source is refused.
    h.specSourceTrust.roots = () => [];

    const check = await runCheck({ listed: false });
    const restore = await runRestore(s1, { listed: false });

    expect(restore.outcome).toBe("pre-restore-refused");
    expectAgreement(check, restore);
    expect(check.remediation).toContain("recorded spec source is not trusted");
    expect(check.remediation).toContain(`rig spec-source set ${seat.rigId} <path-to-rig.yaml>`);
    expect(check.remediation).not.toContain("Start this seat from the rig's recorded spec instead");
    // Restore's own refusal carries the same remediation (not only the check that predicts it).
    const refused = await h.restore.restore(s1, { adapters: { "claude-code": h.adapter }, fsOps: { exists } });
    expect(refused.ok).toBe(false);
    const remediations = !refused.ok && "result" in refused ? (refused.result.blockers ?? []).map((b: { remediation?: string }) => b.remediation ?? "") : [];
    expect(remediations.some((r) => r.includes(`rig spec-source set ${seat.rigId} <path-to-rig.yaml>`))).toBe(true);
    expect(remediations.some((r) => r.includes("Start this seat from the rig's recorded spec instead"))).toBe(false);
  });

  // The seat has no row of its own (it was removed, or never launched here) and the restored snapshot's copy is broken:
  // the newest usable copy is replayed, and the check says so too.
  it("unlisted, no own row, the restored snapshot's copy is broken, an earlier one is not -> starts from the earlier copy", async () => {
    h = createRestoreHarness();
    const seat = await h.launchRig();
    policyFresh(seat.nodeId);
    const s1 = await h.down(seat.rigId);
    setCol(seat.nodeId, "projection_entries_json", "{}");
    const s2 = downCapture(seat.rigId);
    h.db.prepare("DELETE FROM node_startup_context WHERE node_id = ?").run(seat.nodeId);

    const check = await runCheck({ listed: false });
    const restore = await runRestore(s2, { listed: false });

    expect(restore.outcome, restore.text).toBe("ok");
    expectAgreement(check, restore);
    expect(restore.warnings.join("\n")).toContain(`it has no saved startup context of its own, and this snapshot's copy cannot be used: projection entries, resolved files, and startup actions must be arrays and runtime must be non-empty. This fresh start replays the copy of its startup files saved in snapshot ${s1}`);
    expect(check.evidence).toContain(`replays the copy of its startup files saved in snapshot ${s1}`);
    expect(must(h.delivered.at(-1)).map((f) => f.absolutePath)).toEqual(copyOf(s1).resolvedStartupFiles.map((f) => f.absolutePath));
  });

  // A newer snapshot copy that names another runtime is not usable for the seat: the search passes it over.
  it("unlisted, a newer snapshot's copy names another runtime -> passed over for the older copy of the seat's runtime", async () => {
    h = createRestoreHarness();
    const seat = await h.launchRig();
    policyFresh(seat.nodeId);
    const s1 = await h.down(seat.rigId);
    setCol(seat.nodeId, "runtime", "codex");
    downCapture(seat.rigId); // its copy names codex

    const restore = await runRestore(s1, { listed: false });

    expect(restore.outcome, restore.text).toBe("ok");
    expect(restore.warnings.join("\n")).toContain(`replays the copy of its startup files saved in snapshot ${s1}`);
    expect(must(h.delivered.at(-1)).map((f) => f.absolutePath)).toEqual(copyOf(s1).resolvedStartupFiles.map((f) => f.absolutePath));
  });

  // --- a seat listed with --fresh on a rig that records no spec (OF-41) ---------------------------------------------
  it.each(SHAPES.map(([name, col, value]) => [name, col, value] as const))(
    "listed, no recorded spec, an earlier snapshot holds a readable copy: %s -> starts from that copy", async (_name, col, value) => {
      h = createRestoreHarness();
      const seat = await h.launchRig({ record: false });
      const s1 = await h.down(seat.rigId);
      setCol(seat.nodeId, col, value);
      const s2 = downCapture(seat.rigId);

      const check = await runCheck({ listed: true });
      const restore = await runRestore(s2, { listed: true });

      expect(restore.outcome, restore.text).toBe("ok");
      expectAgreement(check, restore);
      expect(must(h.delivered.at(-1)).map((f) => f.absolutePath)).toEqual(copyOf(s1).resolvedStartupFiles.map((f) => f.absolutePath));
      // S1 and S2 name the same files when only the projection or actions broke: the snapshot named is what tells them apart.
      expect(restore.warnings.join("\n")).toContain(`replays the copy of its startup files saved in snapshot ${s1}`);
      expect(readStoredStartupContext(new SqliteSeatStartupRecords(h.db), mintNodeId(seat.nodeId), ".").ok, "the seat's own row is readable again").toBe(true);
    });

  it.each(SHAPES.map(([name, col, value]) => [name, col, value] as const))(
    "listed, no recorded spec, only the snapshot rig down took after the break: %s -> the seat is refused, the check is red with the same text", async (_name, col, value) => {
      h = createRestoreHarness();
      const seat = await h.launchRig({ record: false });
      setCol(seat.nodeId, col, value);
      const s1 = await h.down(seat.rigId);

      const check = await runCheck({ listed: true });
      const restore = await runRestore(s1, { listed: true });

      expect(restore.outcome, restore.text).toBe("seat-refused");
      expect(restore.text).toContain("no snapshot of this rig holds a readable copy of its startup files");
      expectAgreement(check, restore);
    });

  // Listed, not JSON (N-C3 on the listed path): `rig down` cannot copy the row, so the earlier snapshot is restored.
  it.each(NOT_JSON.map(([name, col, value]) => [name, col, value] as const))(
    "listed, no recorded spec, not JSON: %s -> starts from the earlier snapshot's copy; with that copy broken too, the seat is refused", async (_name, col, value) => {
      h = createRestoreHarness();
      const seat = await h.launchRig({ record: false });
      const s1 = await h.down(seat.rigId);
      setCol(seat.nodeId, col, value);

      const check = await runCheck({ listed: true });
      const restore = await runRestore(s1, { listed: true });
      expect(restore.outcome, restore.text).toBe("ok");
      expectAgreement(check, restore);
      expect(must(h.delivered.at(-1)).map((f) => f.absolutePath)).toEqual(copyOf(s1).resolvedStartupFiles.map((f) => f.absolutePath));
      expect(readStoredStartupContext(new SqliteSeatStartupRecords(h.db), mintNodeId(seat.nodeId), ".").ok, "the seat's own row is readable again").toBe(true);

      const s2 = await h.down(seat.rigId);
      setCol(seat.nodeId, col, value);
      for (const row of h.db.prepare("SELECT id FROM snapshots").all() as { id: string }[]) {
        const data = JSON.parse((h.db.prepare("SELECT data FROM snapshots WHERE id = ?").get(row.id) as { data: string }).data) as SnapshotContextBlob;
        for (const key of Object.keys(data.nodeStartupContext ?? {})) if (data.nodeStartupContext?.[key]) data.nodeStartupContext[key].resolvedStartupFiles = {};
        h.db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), row.id);
      }
      const check2 = await runCheck({ listed: true });
      const refused = await runRestore(s2, { listed: true });
      expect(refused.outcome, refused.text).toBe("seat-refused");
      expect(refused.text).toContain("no snapshot of this rig holds a readable copy of its startup files, and its saved startup context cannot be used: a column is not JSON");
      expectAgreement(check2, refused);
    });

  // --- OF-36 Q2: `--startup-from snapshot:<id>`, predicted by the check exactly as restore decides it ---------------
  it("Q2 listed with --startup-from snapshot:<id>: a usable copy comes up and the check is not red; a foreign snapshot is refused and the check says so", async () => {
    h = createRestoreHarness();
    const seat = await h.launchRig({ record: false });
    const s1 = h.snapshotCapture.captureSnapshot(mintRigId(seat.rigId), "manual").id;
    setCol(seat.nodeId, "projection_entries_json", "{}");
    const s2 = await h.down(seat.rigId);
    const foreign = h.snapshotCapture.captureSnapshot(h.rigRepo.createRig("other").id, "manual").id;

    const refusedCheck = await runCheck({ listed: true, startupFrom: `snapshot:${foreign}` });
    const refused = await runRestore(s2, { listed: true, startupFrom: `snapshot:${foreign}` });
    expect(refused.outcome, refused.text).toBe("seat-refused");
    expect(refused.text).toMatch(new RegExp(`^Snapshot ${foreign} belongs to another rig`));
    expectAgreement(refusedCheck, refused);

    const okCheck = await runCheck({ listed: true, startupFrom: `snapshot:${s1}` });
    const ok = await runRestore(s2, { listed: true, startupFrom: `snapshot:${s1}` });
    expect(ok.outcome, ok.text).toBe("ok");
    expectAgreement(okCheck, ok);
    expect(must(h.delivered.at(-1)).map((f) => f.absolutePath)).toEqual(copyOf(s1).resolvedStartupFiles.map((f) => f.absolutePath));
  });

  // Battery Q2e survived without this row: with no own row, pre-validation must not check the restored snapshot's copy
  // for a listed seat that names another snapshot (that copy is not what it replays).
  it("Q2 listed with --startup-from snapshot:<id>, no own row, the restored copy names a missing file: not refused", async () => {
    h = createRestoreHarness();
    const seat = await h.launchRig({ record: false });
    const s1 = h.snapshotCapture.captureSnapshot(mintRigId(seat.rigId), "manual").id;
    const s2 = await h.down(seat.rigId);
    const data = JSON.parse((h.db.prepare("SELECT data FROM snapshots WHERE id = ?").get(s2) as { data: string }).data) as SnapshotContextBlob;
    for (const key of Object.keys(data.nodeStartupContext ?? {})) {
      const files = must(must(data.nodeStartupContext)[key]).resolvedStartupFiles as Record<string, unknown>[];
      must(must(data.nodeStartupContext)[key]).resolvedStartupFiles = files.map((f) => ({ ...f, absolutePath: path.join(h.root, "gone", "role.md") }));
    }
    h.db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), s2);
    h.db.prepare("DELETE FROM node_startup_context WHERE node_id = ?").run(seat.nodeId);

    const restore = await runRestore(s2, { listed: true, startupFrom: `snapshot:${s1}` });

    expect(restore.outcome, restore.text).toBe("ok");
    expect(must(h.delivered.at(-1)).map((f) => f.absolutePath)).toEqual(copyOf(s1).resolvedStartupFiles.map((f) => f.absolutePath));
  });

  it("Q2 the accepted spellings of --startup-from", () => {
    expect(["spec", "stored", "snapshot:01ABC", "snapshot:", "snapshot:a b", "snapshot", "SNAPSHOT:01ABC", "file"].map((v) => parseStartupFrom(v)))
      .toEqual(["spec", "stored", "snapshot:01ABC", null, null, null, null, null]);
  });

  // --- a `rig launch` target (launchSingleNode): no pre-restore validation, so the seat itself is refused -------------
  const launchSeat = (rigId: string) => h.restore.launchSingleNode(mintRigId(rigId), mintLogicalId(SEAT), { adapters: { "claude-code": h.adapter }, fsOps: { exists } });
  const breakOnlyCopy = (snapshotId: string) => {
    const row = h.db.prepare("SELECT data FROM snapshots WHERE id = ?").get(snapshotId) as { data: string };
    const data = JSON.parse(row.data) as SnapshotContextBlob;
    for (const key of Object.keys(data.nodeStartupContext ?? {})) must(must(data.nodeStartupContext)[key]).resolvedStartupFiles = {};
    h.db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snapshotId);
  };
  it.each([...SHAPES, ...NOT_JSON, ...RUNTIME].map(([name, col, value]) => [name, col, value] as const))(
    "rig launch, checkpoint_only: %s -> starts from an earlier readable copy and heals; with none, refused before its launch", async (_name, col, value) => {
      h = createRestoreHarness();
      const seat = await h.launchRig({ record: false });
      policyFresh(seat.nodeId);
      const s1 = await h.down(seat.rigId);
      setCol(seat.nodeId, col, value);

      const launched = await launchSeat(seat.rigId);
      const node = launched.ok ? must(must(launched.launched)[0]) : null;
      expect(node?.status, JSON.stringify(launched)).toBe("fresh-primed");
      expect(node?.startupSource).toMatchObject({ kind: "snapshot", reason: "saved_context_unreadable" });
      expect(must(h.delivered.at(-1)).map((f) => f.absolutePath)).toEqual(copyOf(s1).resolvedStartupFiles.map((f) => f.absolutePath));
      expect(readStoredStartupContext(new SqliteSeatStartupRecords(h.db), mintNodeId(seat.nodeId), ".").ok, "the seat's own row is readable again").toBe(true);

      // Again with no snapshot holding a readable copy: the seat is refused before its launch and nothing is started.
      policyFresh(seat.nodeId); // the occupant `rig launch` just started has the default policy again
      const s2 = await h.down(seat.rigId);
      setCol(seat.nodeId, col, value);
      breakOnlyCopy(s1);
      breakOnlyCopy(s2);
      for (const pre of h.db.prepare("SELECT id FROM snapshots WHERE kind = 'pre_restore'").all() as { id: string }[]) breakOnlyCopy(pre.id);
      const refused = await launchSeat(seat.rigId);
      expect(refused.ok).toBe(false);
      const refusedNode = must(must(refused.launched)[0]);
      expect(refusedNode.status, JSON.stringify(refused)).toBe("failed");
      expect(refusedNode.error).toMatch(/^Fresh start refused: dev\.impl: no snapshot of this rig holds a readable copy of its startup files, and its saved startup context cannot be used: /);
      expect(refusedNode.error).toContain("There is no spec to re-read for this seat");
      expect(refusedNode.error).toMatch(/No session was started\.$/);
      expect(h.delivered).toEqual([]);
      expect(await tmuxSessions()).toEqual([]);
    });

  // --- a seat that resumes, from a snapshot rig down took after the break (D5 on the resume path) ---------------------
  // A seat that resumes replays nothing, so a broken copy must not change its outcome. The control is the same restore
  // with the copy untouched (in this harness a resume ends attention_required for reasons unrelated to the copy).
  async function resumeOutcome(breakIt: ((nodeId: string) => void) | null): Promise<{ outcome: Outcome; text: string }> {
    h = createRestoreHarness();
    const seat = await h.launchRig();
    breakIt?.(seat.nodeId);
    const s1 = await h.down(seat.rigId);
    const out = await runRestore(s1, { listed: false });
    h.cleanup();
    return out;
  }
  it.each(SHAPES.map(([name, col, value]) => [name, col, value] as const))(
    "a resuming seat whose snapshot copy is broken: %s -> the same outcome as with the copy intact", async (_name, col, value) => {
      const control = await resumeOutcome(null);
      const broken = await resumeOutcome((nodeId) => setCol(nodeId, col, value));
      h = createRestoreHarness(); // afterEach cleans this one

      expect(control.outcome).toBe("attention");
      expect({ outcome: broken.outcome, text: broken.text }).toEqual({ outcome: control.outcome, text: control.text });
    });
});
