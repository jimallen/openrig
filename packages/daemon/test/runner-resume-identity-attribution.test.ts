// workspaces-kpp: the Pi and OMP runners' session identity is decided by SessionRegistry's one resume-identity decision (sl1), under
// a strict per-runtime policy: only the node's registered current occupant may write, and every refusal keeps the route's code,
// status and words byte for byte. Under that decision:
// - a forked seat never takes a session file another row holds (sl1's fork-only rule). Measured on pi 1.4.0: `pi --fork <parent>`
//   writes a NEW session file whose header names the parent (parentSession), and get_state reports the child's path, so a fork that
//   reports its parent's file is reporting a conversation that is not its own;
// - a same-node continuation (a handover that resumed the retiree's file) still records that file;
// - tokenPersisted reports the stored state (write || resumeTokenMatches), Pi included (workspaces-kkrz: it answered
//   validation.ok, so a token the write refused was reported persisted).
// A token held by another NODE's row is workspaces-dnec's refusal, inside the write primitives; not pinned here.
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { tmuxStub } from "./helpers/tmux-stub.js";
import { OmpRuntimeAdapter } from "../src/adapters/omp-runtime-adapter.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";

import { reserveGeneration } from "./helpers/reserve-generation.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
const SEAT = "dev-worker@runner-attr";
const RETIREE_GEN = "11111111-1111-4111-8111-111111111111";
const SUCCESSOR_GEN = "22222222-2222-4222-8222-222222222222";
const UNREGISTERED_GEN = "33333333-3333-4333-8333-333333333333";
const RESTORED_GEN = "44444444-4444-4444-8444-444444444444";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

/** Two real session files on disk (the OMP route only records a file that exists): the retiree's (a fork's parent) and the
 *  successor's own. Removed file by file, never recursively. */
function sessionFiles() {
  const dir = mkdtempSync(path.join(tmpdir(), "kpp-runner-attr-"));
  const parent = path.join(dir, "2026-11-21T04-00-00-000Z_parent.jsonl");
  const own = path.join(dir, "2026-11-21T04-33-18-859Z_own.jsonl");
  for (const file of [parent, own]) writeFileSync(file, "{\"type\":\"session\"}\n");
  cleanups.push(() => { unlinkSync(parent); unlinkSync(own); rmdirSync(dir); });
  return { parent, own };
}

/** The OMP adapter's sidecar read, answering the file the runner last reported (what the route compares the body against). */
class SidecarOmp extends OmpRuntimeAdapter {
  constructor(private readonly sidecar: { file: string | null }) {
    super({
      tmux: tmuxStub({}),
      fsOps: { readFile: () => "", writeFile: () => undefined, exists: () => false, mkdirp: () => undefined },
      stateRoot: "/unused",
      runnerEntryPath: "unused",
    });
  }
  override readSessionFile(): { ok: true; sessionFile: string } | { ok: false; reason: string } {
    return this.sidecar.file ? { ok: true, sessionFile: this.sidecar.file } : { ok: false, reason: "missing_sidecar" };
  }
}

type Row = { id: string; status: string; resume_token: string | null; resume_provenance: string | null };

/** A seat handed over once: the retiree's superseded row holding `retireeFile`, the successor's running row with none yet, the
 *  successor's generation current. `forked` marks the node a fork whose own file is pending. */
function handedOver(runtime: "pi" | "omp", retireeFile: string, forked: boolean) {
  const db: Database.Database = createFullTestDb();
  cleanups.push(() => db.close());
  const resumeType = runtime === "pi" ? "pi_session_file" : "omp_session_file";
  const rig = new RigRepository(new SqliteRigRepositoryRecords(db)).createRig("runner-attr");
  const node = new RigRepository(new SqliteRigRepositoryRecords(db)).addNode(rig.id, mintLogicalId("dev.worker"), { runtime });
  const reg = new SessionRegistry(db, new SqliteSessionRecords(db));
  const retiree = reg.registerSession(node.id, mintSessionName(SEAT), "initial", RETIREE_GEN);
  updateResumeToken(reg, retiree.id, resumeType, retireeFile, "hook");
  forceSessionStatus(reg, retiree.id, "superseded");
  const successor = reg.registerSession(node.id, mintSessionName(SEAT), "handover", SUCCESSOR_GEN);
  forceSessionStatus(reg, successor.id, "running");
  if (forked) db.prepare("UPDATE nodes SET continuity_outcome = 'forked' WHERE id = ?").run(node.id);
  const sidecar = { file: null as string | null };
  const { app, sessionRegistry } = createTestApp(db, { activityHookToken: "tok", adapters: { omp: new SidecarOmp(sidecar) } });
  const post = async (sessionFile: string, generation?: string) => {
    sidecar.file = sessionFile;
    const res = await app.request("/api/activity/hooks", {
      method: "POST",
      headers: { "content-type": "application/json", "x-openrig-activity-token": "tok" },
      body: JSON.stringify({ eventFamily: "session_identity", sessionName: SEAT, runtime, sessionId: "native-id", sessionFile, ...(generation ? { generation } : {}) }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const rows = () => db.prepare("SELECT id, status, resume_token, resume_provenance FROM sessions ORDER BY id").all() as Row[];
  const successorRow = () => rows().find((r) => r.id === successor.id)!;
  return { db, reg: sessionRegistry, nodeId: node.id, resumeType, post, rows, successorRow, successorId: successor.id, retireeId: retiree.id };
}

for (const runtime of ["pi", "omp"] as const) {
  const label = runtime === "pi" ? "Pi" : "OMP";
  describe(`workspaces-kpp: ${label} session identity goes through the registry's one decision`, () => {
    it("a forked seat's running row never takes the fork parent's session file, which another row holds", async () => {
      const files = sessionFiles();
      const f = handedOver(runtime, files.parent, true);
      const res = await f.post(files.parent, SUCCESSOR_GEN);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: true, tokenPersisted: false });
      expect(f.successorRow().resume_token).toBeNull();
      expect(f.rows().find((r) => r.id === f.retireeId)!.resume_token, "the parent's own row keeps its file").toBe(files.parent);
    });

    it("control: a forked seat records its OWN new session file", async () => {
      const files = sessionFiles();
      const f = handedOver(runtime, files.parent, true);
      expect((await f.post(files.own, SUCCESSOR_GEN)).body).toMatchObject({ ok: true, tokenPersisted: true });
      expect(f.successorRow().resume_token).toBe(files.own);
    });

    it("a same-node continuation (not a fork) records the retiree's session file it resumed", async () => {
      const files = sessionFiles();
      const f = handedOver(runtime, files.parent, false);
      expect((await f.post(files.parent, SUCCESSOR_GEN)).body).toMatchObject({ ok: true, tokenPersisted: true });
      expect(f.successorRow().resume_token).toBe(files.parent);
    });

    it("a seat forked earlier and later restored onto its OWN session file (its previous row holds it) records that file", async () => {
      const files = sessionFiles();
      const f = handedOver(runtime, files.parent, true);
      // The fork's occupant recorded its own file; then the seat was restored: that row ended and a new occupant resumes the file.
      updateResumeToken(f.reg, f.successorId, f.resumeType, files.own, "hook");
      forceSessionStatus(f.reg, f.successorId, "exited");
      const restored = f.reg.registerSession(f.nodeId, mintSessionName(SEAT), "initial", RESTORED_GEN);
      forceSessionStatus(f.reg, restored.id, "running");
      // workspaces-mo3k: the restore's launch is not a fork, so it clears the fork's 'forked' before the harness starts; the
      // runner's first post can land before that launch records 'resumed', so it meets the cleared column.
      new RigRepository(new SqliteRigRepositoryRecords(f.db)).recordNodeContinuityOutcome(f.nodeId, null);
      expect((await f.post(files.own, RESTORED_GEN)).body).toMatchObject({ ok: true, tokenPersisted: true });
      expect(f.rows().find((r) => r.id === restored.id)!.resume_token).toBe(files.own);
    });

    it("tokenPersisted reports the stored state: a file the write refused (an operator token holds the row) is not persisted", async () => {
      const files = sessionFiles();
      const f = handedOver(runtime, files.parent, false);
      updateResumeToken(f.reg, f.successorId, f.resumeType, files.own, "operator");
      expect((await f.post(files.parent, SUCCESSOR_GEN)).body).toMatchObject({ ok: true, tokenPersisted: false });
      expect(f.successorRow()).toMatchObject({ resume_token: files.own, resume_provenance: "operator" });
      expect((await f.post(files.own, SUCCESSOR_GEN)).body, "the file the row already holds is persisted").toMatchObject({ tokenPersisted: true });
    });

    describe("refusals keep the route's code, status and words, and write nothing", () => {
      const occupant = `${label} session identity ignored: emitter is not the registered current occupant.`;
      const cases: Array<[string, string | undefined, number, string, string]> = [
        ["no generation", undefined, 409, "generation_unverifiable", occupant],
        ["a generation the node never registered", UNREGISTERED_GEN, 409, "generation_unresolvable", occupant],
        ["the retiree's superseded generation", RETIREE_GEN, 409, "generation_mismatch", occupant],
      ];
      for (const [name, generation, status, code, error] of cases) {
        it(name, async () => {
          const files = sessionFiles();
          const f = handedOver(runtime, files.parent, false);
          const before = f.rows();
          const res = await f.post(files.own, generation);
          expect(res).toEqual({ status, body: { ok: false, code, tokenPersisted: false, error } });
          expect(f.rows()).toEqual(before);
        });
      }

      it("a ledger that cannot be read: 503 generation_resolver_error", async () => {
        const files = sessionFiles();
        const f = handedOver(runtime, files.parent, false);
        const before = f.rows();
        const ledgerSpy = vi.spyOn(SqliteSessionRecords.prototype, "currentTenureOf").mockImplementation(() => { throw new Error("fixture: ledger unreadable"); });
        const res = await f.post(files.own, SUCCESSOR_GEN);
        ledgerSpy.mockRestore();
        expect(res).toEqual({ status: 503, body: { ok: false, code: "generation_resolver_error", tokenPersisted: false, error: `${label} session identity ignored: occupant generation is unavailable.` } });
        expect(f.rows()).toEqual(before);
      });

      it("a generation in flight but not registered yet is not held for a runner: generation_unresolvable", async () => {
        const files = sessionFiles();
        const f = handedOver(runtime, files.parent, false);
        const inFlight = reserveGeneration(f.reg.sessionRecords);
        expect(inFlight, "premise: the launch reserved a generation").toEqual(expect.any(String));
        const res = await f.post(files.own, inFlight ?? undefined);
        expect(res).toEqual({ status: 409, body: { ok: false, code: "generation_unresolvable", tokenPersisted: false, error: occupant } });
      });
    });
  });
}
