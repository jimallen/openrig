import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteForkSources } from "../src/adapters/sqlite-fork-sources.js";
// OPR.0.4.3.05 seat-forking closeout — the narrow daemon fork composer route
// (POST /api/agent-images/fork). Proves the three driver-note invariants:
//   1. resume-token discovery runs server-side (resume-token-discovery.ts).
//   2. the native resume id is kept DAEMON-LOCAL — never in the route response.
//   3. --keep-image pins the image AND the evidence guard protects it AFTER
//      pinning (pin-on-keep is a real, shipped protection mechanism).

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { ulid } from "ulid";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { AgentImageLibraryService } from "../src/domain/agent-images/agent-image-library-service.js";
import { evaluateProtection } from "../src/domain/agent-images/evidence-guard.js";
import { agentImagesRoutes } from "../src/routes/agent-images.js";
import type { CaptureSnapshotOpts, PendingCaptureSnapshotResult, SnapshotCapturer } from "../src/domain/agent-images/snapshot-capturer.js";
import type { AgentImageManifest } from "../src/domain/agent-images/agent-image-types.js";
import type { PodRigInstantiator, AddMemberOutcome } from "../src/domain/rigspec-instantiator.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeImageShelf, nodeSpecLibrary } from "./helpers/agent-image-shelves.js";
import type { SeatAdmission, SeatAdmissionVerdict } from "../src/domain/seat-tasks/seat-admission.js";
import { taskRef, type TaskSeat } from "../src/domain/seat-tasks/seat-tasks.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";
import { systemClock } from "../src/adapters/system-clock.js";


const NATIVE_SECRET = "NATIVE-RESUME-ID-MUST-STAY-DAEMON-LOCAL";

function writeImage(root: string, name: string, manifest: string): void {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.yaml"), manifest);
}

describe("agent-images fork composer route (OPR.0.4.3.05)", () => {
  let tmp: string;
  let libRoot: string;
  let specRoot: string;
  let db: Database.Database;
  let rigRepo: RigRepository;
  let dstSeats: Set<string>;

  beforeEach(() => {
    dstSeats = new Set();
    tmp = mkdtempSync(join(tmpdir(), "fork-route-"));
    libRoot = join(tmp, "lib");
    specRoot = join(tmp, "specs");
    mkdirSync(libRoot, { recursive: true });
    mkdirSync(specRoot, { recursive: true });
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  });

  afterEach(() => {
    // Rows spy on the shared node shelf (nodeImageShelf); every spy is restored here so none leaks into the next row.
    vi.restoreAllMocks();
    try { db.close(); } catch { /* ignore */ }
    rmSync(tmp, { recursive: true, force: true });
  });

  /** Seed a claude-code source seat with a native resume id. */
  function seedClaudeSource(sessionName: string, resumeToken: string | null): void {
    const rig = rigRepo.createRig("src-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), {
      runtime: "claude-code",
      cwd: "/Users/op/code/openrig",
      agentRef: "local:agents/impl",
      profile: "default",
    });
    const sessionId = ulid();
    db.prepare(
      `INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'live', ?)`,
    ).run(sessionId, node.id, sessionName, new Date().toISOString());
    if (resumeToken) {
      db.prepare(`UPDATE sessions SET resume_token = ?, resume_type = 'claude_id' WHERE id = ?`).run(resumeToken, sessionId);
    }
  }

  function seedTerminalSource(sessionName: string): void {
    const rig = rigRepo.createRig("term-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("ops.term"), { runtime: "terminal", cwd: "/tmp" });
    db.prepare(
      `INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'live', ?)`,
    ).run(ulid(), node.id, sessionName, new Date().toISOString());
  }

  interface ForkAppEnv {
    Variables: {
      podInstantiator?: PodRigInstantiator;
      agentImageLibrary?: AgentImageLibraryService;
      snapshotCapturer?: SnapshotCapturer;
      seatAdmission?: SeatAdmission;
    };
  }

  function buildApp(opts: {
    addMember: (rigId: string, pod: string, member: Record<string, unknown>, rigRoot: string, o?: unknown) => Promise<AddMemberOutcome>;
    lib?: AgentImageLibraryService;
    capturer?: { capture: SnapshotCapturer["captureForFork"] };
    wireSources?: boolean;
    /** workspaces-gy8r: the add_member gate's tracker, as the server sets it on the context. */
    seatAdmission?: SeatAdmission;
    /** workspaces-0zo6 (verify-qa r2): replaces the fakes' target-rig lookup. */
    targetRig?: (rigId: string) => { name: string; seats: ReadonlySet<string> } | null;
  }): Hono<ForkAppEnv> {
    const app: Hono<ForkAppEnv> = new Hono();
    const podInstantiator = stubOf<PodRigInstantiator>({ addMemberToPod: vi.fn(opts.addMember) });
    app.use("*", async (c, next) => {
      c.set("podInstantiator", podInstantiator);
      if (opts.lib) c.set("agentImageLibrary", opts.lib);
      if (opts.capturer) c.set("snapshotCapturer", stubOf<SnapshotCapturer>({ captureForFork: opts.capturer.capture, targetRoot: libRoot }));
      if (opts.seatAdmission) c.set("seatAdmission", opts.seatAdmission);
      await next();
    });
    app.route("/api/agent-images", agentImagesRoutes({ specLibrary: nodeSpecLibrary, specRoots: () => [specRoot], forkSources: opts.wireSources === false ? undefined : new SqliteForkSources(db, new SqliteSessionRecords(db)),
      // workspaces-gy8r: the target rig ("dst-rig" is the fakes' rig): its name, which a --keep-image fork admits its seat by before any
      // capture, and its seats, which decide whether a failed fork created one (dstSeats: a fake that creates a seat adds it there).
      targetRig: opts.targetRig ?? ((rigId) => (rigId === "dst-rig" ? { name: "dst", seats: dstSeats } : null)) }));
    return app;
  }

  // workspaces-gy8r: every fork names its task; a body that sets `task` (or `task: undefined`, to omit it) overrides the default.
  async function post(app: Hono<ForkAppEnv>, body: Record<string, unknown>) {
    return app.request("/api/agent-images/fork", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task: "workspaces-gy8r", ...body }),
    });
  }

  // An addMemberToPod fake that runs the gate the converge op hands it, as the real one does at step 5b, and creates nothing when refused.
  const hasAdmit = (o: unknown): o is { admit: (seat: TaskSeat) => Promise<SeatAdmissionVerdict> } =>
    typeof o === "object" && o !== null && "admit" in o && typeof o.admit === "function";
  const gatedAddMember = () => vi.fn(async (_rigId: string, _pod: string, _member: Record<string, unknown>, _rigRoot: string, o?: unknown): Promise<AddMemberOutcome> => {
    if (!hasAdmit(o)) throw new Error("convergeOp passed no admit gate");
    const verdict = await o.admit({ rigName: "dst", logicalId: mintLogicalId("dev.forked"), sessionName: "dev-forked@dst" });
    if (!verdict.admitted) return { ok: false, code: verdict.code, message: verdict.message };
    return { ok: true, result: { podId: "p1", podNamespace: "dev", node: { logicalId: mintLogicalId("dev.forked"), nodeId: "n2", status: "launched", sessionName: mintSessionName("dev-forked@dst") }, edges: [] } };
  });

  describe("seat admission (gy8r): the fork route is gated like the members route", () => {
    it("a fork with no task is refused task_required before any snapshot, and add_member is never called", async () => {
      seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
      const addMember = gatedAddMember();
      // No snapshot capturer is wired: a task check placed after the keep-image step would answer 503 snapshot_capturer_unavailable, not 400.
      const app = buildApp({ addMember, seatAdmission: { tracker: () => null } });
      const res = await post(app, { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked", keepImage: true, task: undefined });
      expect(res.status).toBe(400);
      expect((await res.json() as { code: string }).code).toBe("task_required");
      expect(addMember).not.toHaveBeenCalled();
    });

    it("a fork whose task the tracker does not report open is refused task_not_open (409)", async () => {
      seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
      const app = buildApp({ addMember: gatedAddMember(), seatAdmission: { tracker: () => ({ source: "command", tasksRepresenting: () => Promise.resolve({ kind: "known", tasks: [] }) }) } });
      const res = await post(app, { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked" });
      expect(res.status).toBe(409);
      expect((await res.json() as { code: string }).code).toBe("task_not_open");
    });

    it("a fork whose tracker cannot answer is refused task_unknown (503), and with no admission wired too", async () => {
      seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
      const failing = buildApp({ addMember: gatedAddMember(), seatAdmission: { tracker: () => ({ source: "command", tasksRepresenting: () => Promise.resolve({ kind: "unknown", reason: "exit 2" }) }) } });
      const res = await post(failing, { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked" });
      expect(res.status).toBe(503);
      expect((await res.json() as { code: string }).code).toBe("task_unknown");
      const unwired = buildApp({ addMember: gatedAddMember() });
      const res2 = await post(unwired, { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked" });
      expect(res2.status).toBe(503);
      expect((await res2.json() as { code: string }).code).toBe("task_unknown");
    });

    // verify-qa, 2026-12-01: a refused --keep-image fork answered task_not_open but left its snapshot pinned. The full admission (tracker included)
    // now runs before any capture or pin, so a refusal leaves no image behind.
    it("a --keep-image fork the tracker refuses captures and pins nothing: no image is left behind", async () => {
      seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
      const lib = new AgentImageLibraryService({ shelf: nodeImageShelf, roots: [{ path: libRoot, sourceType: "user_file" }], clock: systemClock });
      const capture = vi.fn((): never => { throw new Error("no snapshot may be captured for a refused fork"); });
      const pin = vi.spyOn(nodeImageShelf, "pin");
      const addMember = gatedAddMember();
      const app = buildApp({ addMember, lib, capturer: { capture }, seatAdmission: { tracker: () => ({ source: "command", tasksRepresenting: () => Promise.resolve({ kind: "known", tasks: [] }) }) } });
      const res = await post(app, { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked", keepImage: true, imageName: "refused" });
      expect(res.status).toBe(409);
      const body = await res.json() as { code: string; image?: unknown };
      expect(body.code).toBe("task_not_open");
      expect(body.image).toBeUndefined();
      expect(capture).not.toHaveBeenCalled();
      expect(pin).not.toHaveBeenCalled();
      expect(lib.list()).toEqual([]);
      expect(addMember).not.toHaveBeenCalled();
    });

    it("a --keep-image fork into a rig that does not exist is refused rig_not_found before any capture", async () => {
      seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
      const capture = vi.fn((): never => { throw new Error("no snapshot may be captured for an unknown rig"); });
      const lib = new AgentImageLibraryService({ shelf: nodeImageShelf, roots: [{ path: libRoot, sourceType: "user_file" }], clock: systemClock });
      const app = buildApp({ addMember: gatedAddMember(), lib, capturer: { capture }, seatAdmission: { tracker: () => null } });
      const res = await post(app, { sourceSession: "dev-impl@src-rig", rigId: "no-such-rig", pod: "dev", member: "forked", keepImage: true });
      expect(res.status).toBe(404);
      expect((await res.json() as { code: string }).code).toBe("rig_not_found");
      expect(capture).not.toHaveBeenCalled();
    });

    // workspaces-0zo6 (verify-qa, gy8r fix review): a --keep-image fork that fails anywhere after its capture and creates no seat leaves
    // no image: not in the library, not on disk, not in the response. A failure after its seat exists keeps the image, which the seat's
    // first-start retry needs.
    describe("a kept image is discarded on every exit after capture that creates no seat (0zo6)", () => {
      const OPEN = { kind: "known" as const, tasks: [must(taskRef("workspaces-gy8r"))] };
      const CLOSED = { kind: "known" as const, tasks: [] };
      const tracker = (...answers: (typeof OPEN | typeof CLOSED)[]) => {
        const calls = { n: 0 };
        const admission: SeatAdmission = { tracker: () => ({ source: "command", tasksRepresenting: () => Promise.resolve(must(answers[Math.min(calls.n++, answers.length - 1)])) }) };
        return { admission, calls };
      };
      const capturerInto = (lib: AgentImageLibraryService, imagePath?: (name: string) => string) => vi.fn((o: CaptureSnapshotOpts): PendingCaptureSnapshotResult => {
        const manifest: AgentImageManifest = { name: o.name, version: o.version ?? "1", runtime: "claude-code", sourceSeat: "dev-impl@src-rig", sourceSessionId: NATIVE_SECRET, sourceResumeToken: NATIVE_SECRET, createdAt: "2026-12-01T00:00:00.000Z", files: [] };
        if (imagePath) {
          writeImage(libRoot, o.name, `\nname: ${o.name}\nversion: ${o.version ?? "1"}\nruntime: claude-code\nsource_seat: dev-impl@src-rig\nsource_session_id: ${NATIVE_SECRET}\nsource_resume_token: ${NATIVE_SECRET}\nfiles: []\n`);
          lib.scan();
          const outside = imagePath(o.name);
          return { imageId: `agent-image:${o.name}:${o.version ?? "1"}`, imagePath: outside, manifest, installReceipt: { imagePath: outside } };
        }
        const installReceipt = lib.installPending(libRoot, manifest, new Map());
        lib.scan();
        return { imageId: `agent-image:${o.name}:${o.version ?? "1"}`, imagePath: installReceipt.imagePath, manifest, installReceipt };
      });
      const newLib = () => new AgentImageLibraryService({ shelf: nodeImageShelf, roots: [{ path: libRoot, sourceType: "user_file" }], clock: systemClock });
      /** add_member that runs the converge gate, then does `after` (the step that fails). */
      const addMemberThen = (after: () => Promise<AddMemberOutcome>) => vi.fn(async (_r: string, _p: string, _m: Record<string, unknown>, _root: string, o?: unknown): Promise<AddMemberOutcome> => {
        if (!hasAdmit(o)) throw new Error("convergeOp passed no admit gate");
        const verdict = await o.admit({ rigName: "dst", logicalId: mintLogicalId("dev.forked"), sessionName: "dev-forked@dst" });
        if (!verdict.admitted) return { ok: false, code: verdict.code, message: verdict.message };
        return after();
      });
      const forkKeepingImage = (app: Hono<ForkAppEnv>, imageName: string) => post(app, { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked", keepImage: true, imageName });

      it("the tracker answers open, then closed at convergence: 409 task_not_open, one capture, and no image anywhere", async () => {
        seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
        const lib = newLib();
        const capture = capturerInto(lib);
        const t = tracker(OPEN, CLOSED);
        const app = buildApp({ addMember: gatedAddMember(), lib, capturer: { capture }, seatAdmission: t.admission });
        const res = await forkKeepingImage(app, "racing");
        expect(res.status).toBe(409);
        const body = await res.json() as { code: string; image?: unknown };
        expect(body.code).toBe("task_not_open");
        expect(body.image).toBeUndefined();
        expect(t.calls.n).toBe(2);
        expect(capture).toHaveBeenCalledTimes(1);
        expect(lib.list()).toEqual([]);
        expect(existsSync(join(libRoot, "racing"))).toBe(false);
      });

      it("add_member reports member_conflict after admission: 409, and no image anywhere", async () => {
        seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
        const lib = newLib();
        const capture = capturerInto(lib);
        const addMember = addMemberThen(() => Promise.resolve({ ok: false, code: "member_conflict", message: 'Member "dev.forked" already exists' }));
        const app = buildApp({ addMember, lib, capturer: { capture }, seatAdmission: tracker(OPEN).admission });
        const res = await forkKeepingImage(app, "conflicting");
        expect(res.status).toBe(409);
        const body = await res.json() as { code: string; image?: unknown };
        expect(body.code).toBe("member_conflict");
        expect(body.image).toBeUndefined();
        expect(capture).toHaveBeenCalledTimes(1);
        expect(lib.list()).toEqual([]);
        expect(existsSync(join(libRoot, "conflicting"))).toBe(false);
      });

      it("a member_conflict even with the seat present afterwards (another request made it) discards this fork's image", async () => {
        seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
        const lib = newLib();
        const addMember = addMemberThen(() => { dstSeats.add("dev.forked"); return Promise.resolve({ ok: false, code: "member_conflict", message: "taken meanwhile" }); });
        const app = buildApp({ addMember, lib, capturer: { capture: capturerInto(lib) }, seatAdmission: tracker(OPEN).admission });
        const res = await forkKeepingImage(app, "raced-conflict");
        expect(res.status).toBe(409);
        expect((await res.json() as { image?: unknown }).image).toBeUndefined();
        expect(lib.list()).toEqual([]);
      });

      it("add_member throws: 500 fork_failed, and no image anywhere", async () => {
        seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
        const lib = newLib();
        const addMember = addMemberThen(() => Promise.reject(new Error("database is locked")));
        const app = buildApp({ addMember, lib, capturer: { capture: capturerInto(lib) }, seatAdmission: tracker(OPEN).admission });
        const res = await forkKeepingImage(app, "thrown");
        expect(res.status).toBe(500);
        const body = await res.json() as { error: string; image?: unknown };
        expect(body.error).toBe("fork_failed");
        expect(body.image).toBeUndefined();
        expect(lib.list()).toEqual([]);
        expect(existsSync(join(libRoot, "thrown"))).toBe(false);
      });

      it("the pin fails after the capture: 500, and the captured image is not left behind", async () => {
        seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
        const lib = newLib();
        vi.spyOn(nodeImageShelf, "pin").mockImplementation(() => { throw new Error("disk full"); });
        const addMember = gatedAddMember();
        const app = buildApp({ addMember, lib, capturer: { capture: capturerInto(lib) }, seatAdmission: tracker(OPEN).admission });
        const res = await forkKeepingImage(app, "unpinnable");
        expect(res.status).toBe(500);
        expect((await res.json() as { image?: unknown }).image).toBeUndefined();
        expect(lib.list()).toEqual([]);
        expect(existsSync(join(libRoot, "unpinnable"))).toBe(false);
        expect(addMember).not.toHaveBeenCalled();
      });

      // workspaces-vftk (verify-qa's probe, gy8r PR-B round 3): the image folder is made unwritable before the refusal, so neither the unpin nor
      // the removal can run. The answer must say the pin remains (pinned: true, unpinFailed naming the error), never pinned: false.
      it.skipIf(process.getuid?.() === 0)("an image folder that cannot be written: the answer reports the pin that remains, and why", async () => {
        seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
        const lib = newLib();
        const dir = join(libRoot, "unwritable");
        const addMember = addMemberThen(() => { chmodSync(dir, 0o555); return Promise.resolve({ ok: false, code: "member_conflict", message: "taken" }); });
        const app = buildApp({ addMember, lib, capturer: { capture: capturerInto(lib) }, seatAdmission: tracker(OPEN).admission });
        try {
          const res = await forkKeepingImage(app, "unwritable");
          const body = await res.json() as { code?: string; image?: { id?: string; pinned?: boolean; unpinFailed?: string; discardFailed?: string } };
          expect(res.status).toBe(409);
          expect(body.code).toBe("member_conflict");
          expect(existsSync(join(dir, ".pinned"))).toBe(true);
          expect(body.image).toMatchObject({ id: "agent-image:unwritable:1", pinned: true });
          expect(body.image?.unpinFailed).toContain(join(dir, ".pinned"));
          expect(body.image?.discardFailed).toBeTruthy();
        } finally {
          chmodSync(dir, 0o755);
        }
      });

      it("materialize_error with no seat created discards the image", async () => {
        seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
        const lib = newLib();
        const addMember = addMemberThen(() => Promise.resolve({ ok: false, code: "materialize_error", message: "materialize failed" }));
        const app = buildApp({ addMember, lib, capturer: { capture: capturerInto(lib) }, seatAdmission: tracker(OPEN).admission });
        const res = await forkKeepingImage(app, "unmade");
        expect(res.status).toBe(500);
        expect((await res.json() as { image?: unknown }).image).toBeUndefined();
        expect(lib.list()).toEqual([]);
      });

      it("a launch that fails after the seat exists KEEPS the pinned image (the seat's retry needs it) and reports it", async () => {
        seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
        const lib = newLib();
        const addMember = addMemberThen(() => { dstSeats.add("dev.forked"); return Promise.resolve({ ok: false, code: "materialize_error", message: "launch failed" }); });
        const app = buildApp({ addMember, lib, capturer: { capture: capturerInto(lib) }, seatAdmission: tracker(OPEN).admission });
        const res = await forkKeepingImage(app, "seated");
        expect(res.status).toBe(500);
        const body = await res.json() as { ok?: boolean; message?: string; image?: unknown; retainedSeat?: string };
        expect(body).toMatchObject({ ok: false, retainedSeat: "dev.forked", image: { id: "agent-image:seated:1", name: "seated", version: "1", pinned: true } });
        expect(body.message).toContain("dev.forked");
        expect(body.message).toContain("seated v1");
        expect(lib.get("agent-image:seated:1")?.pinned).toBe(true);
      });

      it("retaining a captured fork image calls lib.commitPending on its install receipt so the pending handle is revoked (workspaces-39r49 L111)", async () => {
        seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
        const lib = newLib();
        const commitPending = vi.spyOn(lib, "commitPending");
        const capture = capturerInto(lib);
        const app = buildApp({ addMember: gatedAddMember(), lib, capturer: { capture }, seatAdmission: tracker(OPEN).admission });
        const res = await forkKeepingImage(app, "committed-retain");
        expect(res.status).toBe(201);
        const receipt = capture.mock.results[0]?.value as PendingCaptureSnapshotResult | undefined;
        expect(receipt).toBeDefined();
        expect(commitPending).toHaveBeenCalledTimes(1);
        expect(commitPending).toHaveBeenCalledWith(must(receipt).installReceipt);
        // Once committed, the pending receipt is revoked and cannot discard the retained image.
        expect(() => { lib.discardPending(must(receipt).installReceipt); }).toThrow();
        expect(existsSync(join(libRoot, "committed-retain", "manifest.yaml"))).toBe(true);
      });

      it("a seat that already exists is refused member_conflict before any capture", async () => {
        seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
        dstSeats.add("dev.forked");
        const lib = newLib();
        const capture = vi.fn((): never => { throw new Error("no snapshot may be captured for a seat that exists"); });
        const app = buildApp({ addMember: gatedAddMember(), lib, capturer: { capture }, seatAdmission: tracker(OPEN).admission });
        const res = await forkKeepingImage(app, "existing");
        expect(res.status).toBe(409);
        expect((await res.json() as { code: string }).code).toBe("member_conflict");
        expect(capture).not.toHaveBeenCalled();
      });

      it("a captured path outside the library's roots is never pinned or deleted: the response keeps the image and says the discard was refused", async () => {
        seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
        const lib = newLib();
        const outside = join(tmp, "not-a-root");
        const addMember = addMemberThen(() => Promise.resolve({ ok: false, code: "member_conflict", message: "taken" }));
        const app = buildApp({ addMember, lib, capturer: { capture: capturerInto(lib, (name) => join(outside, name)) }, seatAdmission: tracker(OPEN).admission });
        const res = await forkKeepingImage(app, "stray");
        expect(res.status).not.toBe(201);
        const body = await res.json() as { image?: { id: string; pinned?: boolean; discardFailed?: string } };
        expect(body.image?.id).toBe("agent-image:stray:1");
        expect(body.image?.pinned).toBe(false);
        expect(body.image?.discardFailed).toMatch(/not .*librar/i);
        expect(addMember).not.toHaveBeenCalled();
        // The library's own same-named image (the stub wrote it under the root) is neither pinned nor removed by a fork that never owned it.
        expect(existsSync(join(libRoot, "stray"))).toBe(true);
        expect(existsSync(join(libRoot, "stray", ".pinned"))).toBe(false);
      });

      // verify-qa r2 (third review of b991fb428), each a probe of theirs made a row; exec-cos 13:13Z: the cleanup is one finally over every
      // exit after the capture returns, and every non-success exit unpins the exact image this fork pinned (by its path), then deletes it.
      it("the target-rig lookup throws after the capture (QA_R2_LOOKUP): no image remains and none is returned", async () => {
        seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
        const lib = newLib();
        let lookups = 0;
        const targetRig = () => { if (++lookups === 1) return { name: "dst", seats: new Set<string>() }; throw new Error("rig lookup failed"); };
        const addMember = addMemberThen(() => Promise.resolve({ ok: false, code: "materialize_error", message: "before seat" }));
        const app = buildApp({ addMember, lib, capturer: { capture: capturerInto(lib) }, seatAdmission: tracker(OPEN).admission, targetRig });
        const res = await forkKeepingImage(app, "lookup-throw");
        const text = await res.text();
        expect(res.status).not.toBe(201);
        expect(lookups).toBe(2);
        expect(text).not.toContain('"image"');
        expect(lib.list()).toEqual([]);
        expect(existsSync(join(libRoot, "lookup-throw"))).toBe(false);
      });

      it("a lookup failure after a seat is created names the unknown seat and rig while cleaning the image", async () => {
        seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
        const lib = newLib();
        let lookups = 0;
        const targetRig = () => { if (++lookups === 1) return { name: "dst", seats: new Set<string>() }; throw new Error("lookup unavailable"); };
        const addMember = addMemberThen(() => { dstSeats.add("dev.forked"); return Promise.resolve({ ok: false, code: "materialize_error", message: "launch failed" }); });
        const app = buildApp({ addMember, lib, capturer: { capture: capturerInto(lib) }, seatAdmission: tracker(OPEN).admission, targetRig });
        const res = await forkKeepingImage(app, "unknown-seat");
        const body = await res.json() as { ok?: boolean; message?: string; image?: unknown };
        expect(res.status).toBe(500);
        expect(body.ok).toBe(false);
        for (const text of ["unknown", "dst", "dev.forked", "lookup unavailable"]) expect(body.message).toContain(text);
        expect(body.image).toBeUndefined();
        expect(dstSeats.has("dev.forked")).toBe(true);
        expect(existsSync(join(libRoot, "unknown-seat"))).toBe(false);
      });

      it("a refused fork pins nothing of a same-named image in another root (QA_R2_COLLISION)", async () => {
        seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
        const workspace = join(tmp, "workspace");
        mkdirSync(workspace, { recursive: true });
        writeImage(workspace, "collision", `\nname: collision\nversion: "1"\nruntime: claude-code\nsource_seat: old@rig\nsource_session_id: old\nsource_resume_token: old\nfiles: []\n`);
        const lib = new AgentImageLibraryService({ shelf: nodeImageShelf, roots: [{ path: libRoot, sourceType: "user_file" }, { path: workspace, sourceType: "workspace" }], clock: systemClock });
        lib.scan();
        expect(existsSync(join(workspace, "collision", ".pinned"))).toBe(false);
        const addMember = addMemberThen(() => Promise.resolve({ ok: false, code: "member_conflict", message: "taken" }));
        const capture = capturerInto(lib);
        const app = buildApp({ addMember, lib, capturer: { capture }, seatAdmission: tracker(OPEN).admission });
        const res = await forkKeepingImage(app, "collision");
        expect(res.status).toBe(409);
        const body = await res.json() as { ok: boolean; error: string; message: string; image?: unknown };
        expect(body).toMatchObject({ ok: false, error: "image_ambiguous" });
        expect(body.message).toContain("image_ambiguous");
        expect(body.message).toContain(libRoot);
        expect(body.message).toContain(workspace);
        expect(body.image).toBeUndefined();
        expect(capture).not.toHaveBeenCalled();
        expect(addMember).not.toHaveBeenCalled();
        expect(existsSync(join(libRoot, "collision"))).toBe(false);
        expect(existsSync(join(workspace, "collision"))).toBe(true);
        expect(existsSync(join(workspace, "collision", ".pinned"))).toBe(false);
      });

      it("reports a duplicate introduced after preflight and names the retained seat and image", async () => {
        seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
        const workspace = join(tmp, "workspace-race");
        mkdirSync(workspace, { recursive: true });
        const lib = new AgentImageLibraryService({ shelf: nodeImageShelf, roots: [{ path: libRoot, sourceType: "user_file" }, { path: workspace, sourceType: "workspace" }], clock: systemClock });
        const addMember = addMemberThen(() => {
          writeImage(workspace, "racing", '\nname: racing\nversion: "1"\nruntime: claude-code\nsource_seat: old@rig\nsource_session_id: old\nsource_resume_token: old\nfiles: []\n');
          dstSeats.add("dev.forked");
          let error = "";
          try { lib.currentImage("racing", "1"); } catch (e) { error = `image_ambiguous: ${e instanceof Error ? e.message : String(e)}`; }
          return Promise.resolve({ ok: true, result: { podId: "p1", podNamespace: "dev", node: { logicalId: mintLogicalId("dev.forked"), nodeId: "n2", status: "failed", error }, edges: [] } } satisfies AddMemberOutcome);
        });
        const app = buildApp({ addMember, lib, capturer: { capture: capturerInto(lib) }, seatAdmission: tracker(OPEN).admission });
        const res = await forkKeepingImage(app, "racing");
        const body = await res.json() as { ok: boolean; message: string; image: { pinned: boolean } };
        expect(res.status).toBe(500);
        expect(body.ok).toBe(false);
        for (const text of ["image_ambiguous", libRoot, workspace, "dev.forked", "racing", "pinned for retry"]) expect(body.message).toContain(text);
        expect(body.image.pinned).toBe(true);
        expect(existsSync(join(libRoot, "racing", ".pinned"))).toBe(true);
        expect(existsSync(join(workspace, "racing", ".pinned"))).toBe(false);
      });

      it("the delete fails (QA_R2_UNPIN): the image is unpinned first, and the response names it and the failure", async () => {
        seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
        const lib = newLib();
        vi.spyOn(lib, "discardPending").mockImplementation(() => { throw new Error("delete failed"); });
        const addMember = addMemberThen(() => Promise.resolve({ ok: false, code: "member_conflict", message: "taken" }));
        const app = buildApp({ addMember, lib, capturer: { capture: capturerInto(lib) }, seatAdmission: tracker(OPEN).admission });
        const res = await forkKeepingImage(app, "discard-fail");
        expect(res.status).toBe(409);
        const body = await res.json() as { image?: { id: string; pinned?: boolean; discardFailed?: string; unpinFailed?: string } };
        expect(body.image).toEqual({ id: "agent-image:discard-fail:1", name: "discard-fail", version: "1", pinned: false, discardFailed: "delete failed" });
        expect(lib.list().map((e) => [e.name, e.pinned])).toEqual([["discard-fail", false]]);
        expect(existsSync(join(libRoot, "discard-fail", ".pinned"))).toBe(false);
      });

      it("the delete and the unpin both fail (QA_R2_BOTH): both failures are reported, and the image is reported still pinned", async () => {
        seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
        const lib = newLib();
        vi.spyOn(lib, "discardPending").mockImplementation(() => { throw new Error("delete failed"); });
        const unpin = vi.spyOn(nodeImageShelf, "unpin").mockImplementation(() => { throw new Error("unpin failed"); });
        const addMember = addMemberThen(() => Promise.resolve({ ok: false, code: "member_conflict", message: "taken" }));
        const app = buildApp({ addMember, lib, capturer: { capture: capturerInto(lib) }, seatAdmission: tracker(OPEN).admission });
        const res = await forkKeepingImage(app, "both-fail");
        expect(res.status).toBe(409);
        const body = await res.json() as { image?: { pinned?: boolean; discardFailed?: string; unpinFailed?: string } };
        expect(body.image).toMatchObject({ pinned: true, discardFailed: "delete failed", unpinFailed: "unpin failed" });
        expect(unpin).toHaveBeenCalledTimes(1);
        expect(unpin.mock.calls[0]?.[0]).toBe(join(libRoot, "both-fail"));
      });

      it("the target rig is gone after the capture (verify-qa r2 control): the image is discarded", async () => {
        seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
        const lib = newLib();
        let lookups = 0;
        const targetRig = () => (++lookups === 1 ? { name: "dst", seats: new Set<string>() } : null);
        const addMember = addMemberThen(() => Promise.resolve({ ok: false, code: "materialize_error", message: "no rig" }));
        const app = buildApp({ addMember, lib, capturer: { capture: capturerInto(lib) }, seatAdmission: tracker(OPEN).admission, targetRig });
        const res = await forkKeepingImage(app, "gone-after");
        expect(res.status).toBe(500);
        expect((await res.json() as { image?: unknown }).image).toBeUndefined();
        expect(lib.list()).toEqual([]);
        expect(lookups).toBe(2);
      });

      it("a throw after the seat was created keeps the pinned image for the retry (verify-qa r2 control)", async () => {
        seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
        const lib = newLib();
        const addMember = addMemberThen(() => { dstSeats.add("dev.forked"); return Promise.reject(new Error("launch threw")); });
        const app = buildApp({ addMember, lib, capturer: { capture: capturerInto(lib) }, seatAdmission: tracker(OPEN).admission });
        const res = await forkKeepingImage(app, "throw-after-seat");
        expect(res.status).toBe(500);
        const body = await res.json() as { ok?: boolean; message?: string; image?: { pinned?: boolean }; retainedSeat?: string };
        expect(body).toMatchObject({ ok: false, retainedSeat: "dev.forked", image: { pinned: true } });
        expect(body.message).toContain("dev.forked");
        expect(body.message).toContain("throw-after-seat v1");
        expect(existsSync(join(libRoot, "throw-after-seat", ".pinned"))).toBe(true);
      });
    });

    it("a fork with an open task is admitted (201)", async () => {
      seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
      const app = buildApp({ addMember: gatedAddMember(), seatAdmission: { tracker: () => ({ source: "command", tasksRepresenting: () => Promise.resolve({ kind: "known", tasks: [must(taskRef("workspaces-gy8r"))] }) }) } });
      const res = await post(app, { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked" });
      expect(res.status).toBe(201);
    });
  });

  it("missing fork source port preserves the unavailable response", async () => {
    const app = buildApp({ addMember: vi.fn(() => Promise.resolve(stubOf<AddMemberOutcome>({ ok: true }))), wireSources: false });
    const res = await post(app, { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked" });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "fork_composer_unavailable" });
  });

  it("default fork → add_member(mode:fork, native_id); native id NEVER in response (driver note 2)", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const addMember = vi.fn<(rigId: string, pod: string, member: Record<string, unknown>, rigRoot: string, o?: unknown) => Promise<AddMemberOutcome>>(() => Promise.resolve().then(() => ({
      ok: true as const,
      result: { podId: "p1", podNamespace: "dev", node: { logicalId: mintLogicalId("dev.forked"), nodeId: "n2", status: "launched", sessionName: mintSessionName("forked@dst") }, edges: [] },
    })));
    const app = buildApp({ addMember });

    const res = await post(app, { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked" });
    expect(res.status).toBe(201);
    const raw = await res.text();
    // Native id kept daemon-local — must not leak in the response body.
    expect(raw).not.toContain(NATIVE_SECRET);
    const body = JSON.parse(raw) as { ok?: boolean };
    expect(body.ok).toBe(true);

    // The composed member fragment carried mode:fork + the discovered native id.
    expect(addMember).toHaveBeenCalledTimes(1);
    const [rigId, pod, member] = must(addMember.mock.calls[0]);
    expect(rigId).toBe("dst-rig");
    expect(pod).toBe("dev");
    expect(member["runtime"]).toBe("claude-code");
    expect(member["agent_ref"]).toBe("local:agents/impl");
    expect(member["session_source"]).toEqual({
      mode: "fork",
      ref: { kind: "native_id", value: NATIVE_SECRET },
    });
  });

  it("unknown source session → 404 session_not_found", async () => {
    const app = buildApp({ addMember: vi.fn((): Promise<AddMemberOutcome> => Promise.reject(new Error("add_member must not be reached for an unknown source"))) });
    const res = await post(app, { sourceSession: "nope@nope", rigId: "r", pod: "p", member: "m" });
    expect(res.status).toBe(404);
    expect((await res.json() as { error: string }).error).toBe("session_not_found");
  });

  it("terminal-runtime source → honest reject (400 runtime_unsupported)", async () => {
    seedTerminalSource("ops-term@term-rig");
    const addMember = vi.fn(() => Promise.resolve().then(() => stubOf<AddMemberOutcome>({ ok: true })));
    const app = buildApp({ addMember });
    const res = await post(app, { sourceSession: "ops-term@term-rig", rigId: "r", pod: "p", member: "m" });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toBe("runtime_unsupported");
    expect(addMember).not.toHaveBeenCalled();
  });

  it("source with NO derivable resume token → honest 409, no fabrication, no launch", async () => {
    seedClaudeSource("dev-impl@src-rig", null); // no resume_token, no context_usage
    const addMember = vi.fn(() => Promise.resolve().then(() => stubOf<AddMemberOutcome>({ ok: true })));
    const app = buildApp({ addMember });
    const res = await post(app, { sourceSession: "dev-impl@src-rig", rigId: "r", pod: "p", member: "m" });
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string; message: string };
    expect(body.error).toBe("resume_token_unavailable");
    expect(body.message).toMatch(/fabricated/i);
    expect(addMember).not.toHaveBeenCalled();
  });

  it("member_conflict from add_member → surfaced honestly as 409", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const addMember = vi.fn((): Promise<AddMemberOutcome> => Promise.resolve({
      ok: false as const, code: "member_conflict" as const, message: 'Member "dev.forked" already exists',
    }));
    const app = buildApp({ addMember });
    const res = await post(app, { sourceSession: "dev-impl@src-rig", rigId: "r", pod: "dev", member: "forked" });
    expect(res.status).toBe(409);
    expect((await res.json() as { code: string }).code).toBe("member_conflict");
  });

  it("returns conflict when a fork targets an archived rig", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const addMember = vi.fn((): Promise<AddMemberOutcome> => Promise.resolve({
      ok: false, code: "rig_archived", message: "Rig is archived",
    }));
    const app = buildApp({ addMember });
    const res = await post(app, { sourceSession: "dev-impl@src-rig", rigId: "r", pod: "dev", member: "forked" });
    expect(res.status).toBe(409);
    expect((await res.json() as { code: string }).code).toBe("rig_archived");
  });

  it("--keep-image → durable image is created, PINNED, and evidence-guard-protected AFTER pinning (driver note 3)", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const lib = new AgentImageLibraryService({ shelf: nodeImageShelf, roots: [{ path: libRoot, sourceType: "user_file" }], clock: systemClock });
    // capturer stub installs a real image dir (as the real capturer would) so
    // the route's lib.pin + a subsequent evaluateProtection operate on a real entry.
    const capturer = {
      capture: vi.fn((o: CaptureSnapshotOpts): PendingCaptureSnapshotResult => {
        const manifest: AgentImageManifest = { name: o.name, version: o.version ?? "1", runtime: "claude-code", sourceSeat: "dev-impl@src-rig", sourceSessionId: NATIVE_SECRET, sourceResumeToken: NATIVE_SECRET, createdAt: "2026-12-01T00:00:00.000Z", files: [] };
        const installReceipt = lib.installPending(libRoot, manifest, new Map());
        lib.scan();
        return { imageId: `agent-image:${o.name}:${o.version ?? "1"}`, imagePath: installReceipt.imagePath, manifest, installReceipt };
      }),
    };

    const addMember = vi.fn<(rigId: string, pod: string, member: Record<string, unknown>, rigRoot: string, o?: unknown) => Promise<AddMemberOutcome>>(() => Promise.resolve().then(() => ({
      ok: true as const,
      result: { podId: "p1", podNamespace: "dev", node: { logicalId: mintLogicalId("dev.forked"), nodeId: "n2", status: "launched", sessionName: mintSessionName("forked@dst") }, edges: [] },
    })));
    const app = buildApp({ addMember, lib, capturer, seatAdmission: { tracker: () => null } });

    const res = await post(app, { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked", keepImage: true, imageName: "kept" });
    expect(res.status).toBe(201);
    const raw = await res.text();
    expect(raw).not.toContain(NATIVE_SECRET); // still daemon-local
    const body = JSON.parse(raw) as { image: { id: string; name: string; pinned: boolean } };
    expect(body.image).toEqual({ id: "agent-image:kept:1", name: "kept", version: "1", pinned: true });

    // The image is pinned in the live library...
    expect(must(lib.get("agent-image:kept:1")).pinned).toBe(true);
    // ...and — asserted AFTER pinning — the evidence guard now protects it.
    const protections = evaluateProtection({ specLibrary: nodeSpecLibrary, images: lib.list(), specRoots: [specRoot] });
    const kept = must(protections.find((p) => p.imageId === "agent-image:kept:1"));
    expect(kept.protected).toBe(true);
    expect(kept.reasons).toContain("pinned");

    // Launch went through mode:agent_image (not a raw native id).
    const [, , member] = must(addMember.mock.calls[0]);
    expect(member["session_source"]).toEqual({
      mode: "agent_image", ref: { kind: "image_name", value: "kept", version: "1" },
    });
  });

  it("reports a failed launch as a failure while retaining its created seat", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const addMember = vi.fn(() => Promise.resolve({ ok: true, result: { podId: "p1", podNamespace: "dev", node: { logicalId: mintLogicalId("dev.forked"), nodeId: "n2", status: "failed", error: "fixture launch failure", sessionName: mintSessionName("dev-forked@dst") }, edges: [] } } satisfies AddMemberOutcome));
    const app = buildApp({ addMember });
    const res = await post(app, { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked" });
    expect(res.status).toBe(500);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ ok: false, code: "fork_launch_failed", message: "Fork created seat dev.forked, but launch failed: fixture launch failure. The seat remains for inspection.", result: { node: { status: "failed" } } });
  });

  it("missing required fields → 400", async () => {
    const app = buildApp({ addMember: vi.fn(() => Promise.resolve().then(() => stubOf<AddMemberOutcome>({ ok: true }))) });
    const res = await post(app, { sourceSession: "x@y" });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toBe("missing_required_fields");
  });

  it("returns ok: false when launch throws and post-fork seat lookup also throws (workspaces-39r49 L262)", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const lib = new AgentImageLibraryService({ shelf: nodeImageShelf, roots: [{ path: libRoot, sourceType: "user_file" }], clock: systemClock });
    const capturer = {
      capture: vi.fn((o: CaptureSnapshotOpts): PendingCaptureSnapshotResult => {
        const manifest: AgentImageManifest = { name: o.name, version: o.version ?? "1", runtime: "claude-code", sourceSeat: "dev-impl@src-rig", sourceSessionId: NATIVE_SECRET, sourceResumeToken: NATIVE_SECRET, createdAt: "2026-12-01T00:00:00.000Z", files: [] };
        const installReceipt = lib.installPending(libRoot, manifest, new Map());
        lib.scan();
        return { imageId: `agent-image:${o.name}:${o.version ?? "1"}`, imagePath: installReceipt.imagePath, manifest, installReceipt };
      }),
    };
    let rigLookups = 0;
    const app = buildApp({
      addMember: vi.fn(() => Promise.reject(new Error("launch threw"))),
      lib,
      capturer,
      seatAdmission: { tracker: () => null },
      targetRig: (rigId) => {
        rigLookups += 1;
        if (rigLookups >= 2) throw new Error("post-fork seat lookup failed");
        return rigId === "dst-rig" ? { name: "dst", seats: dstSeats } : null;
      },
    });
    const res = await post(app, { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked", keepImage: true, imageName: "unknown-state" });
    expect(res.status).toBe(500);
    const body = await res.json() as { ok?: boolean; error?: string; message?: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("fork_failed");
    expect(body.message).toContain("post-fork seat lookup failed");
  });
});
