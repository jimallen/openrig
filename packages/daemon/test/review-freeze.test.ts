import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { nodeReviewFiles } from "../src/adapters/node-review-files.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
// OPR.0.4.4.20 FR-6 — approval-triggered frozen export ACs.

import { PathSafety, type AllowlistRoot, NO_PROTECTED_PATHS, type ProtectedPaths } from "../src/domain/files/path-safety.js";
import type { FileIo } from "../src/domain/files/files-ports.js";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { parseSeatCredentialEnforce } from "../src/domain/seat-identity/seat-acting-routes.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { realpathSync, writeFileSync } from "node:fs";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { missionControlActionsSchema } from "../src/db/migrations/037_mission_control_actions.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { nodeSliceIndexerFiles } from "../src/adapters/node-slice-indexer-files.js";
import { ReviewGatherer } from "../src/domain/review/gather.js";
import { SqliteReviewRecords } from "../src/adapters/sqlite-review-records.js";
import { FileWriteService } from "../src/domain/files/file-write-service.js";
import { reviewRoutes } from "../src/routes/review.js";
import { makeFixtureWorkspace, writeFixtureSlice, writeFullGateSet, type FixtureWorkspace } from "./review-fixtures.js";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";

const NOW = "2026-07-04T12:00:00.000Z";

interface Vars { Variables: { reviewGatherer: ReviewGatherer; fileWriteService: FileWriteService; filesAllowlist: AllowlistRoot[]; fileIo: FileIo; protectedPaths: ProtectedPaths } }

interface FreezeResponse {
  ok?: boolean;
  alreadyFrozen?: boolean;
  path?: string;
  error?: string;
  hint?: string;
}

async function jsonOf<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

describe("POST /api/review/freeze", () => {
  let ws: FixtureWorkspace;
  let db: Database.Database;
  let app: Hono<Vars>;
  let gatherer: ReviewGatherer;
  let identity: { enforce: boolean; answer: unknown } | undefined;

  function insertApproveAudit(sliceId: string, scopePath: string) {
    db.prepare(
      `INSERT INTO mission_control_actions (action_id, action_verb, qitem_id, actor_session, acted_at, audit_notes_json)
       VALUES (?, 'approve', NULL, 'approver@host', ?, ?)`,
    ).run(
      `act-${sliceId}`,
      NOW,
      JSON.stringify({ kind: "scope-approval", scope_tier: "slice", scope_id: sliceId, scope_path: scopePath, missions_root: realpathSync(ws.root), approval_scope: "delivery", on_behalf_of: null }),
    );
  }

  beforeEach(() => {
    identity = undefined;
    ws = makeFixtureWorkspace();
    db = createDb(":memory:");
    migrate(db, [coreSchema, eventsSchema, streamItemsSchema, queueItemsSchema, queueTransitionsSchema, missionControlActionsSchema, queueItemSummarySchema]);
    const indexer = new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db), slicesRoot: ws.root, additionalSliceRoots: [], dogfoodEvidenceRoot: null });
    gatherer = new ReviewGatherer({ files: nodeReviewFiles, queueTransitions: new SqliteQueueTransitions(db), queueItems: new SqliteQueueItems(db), repository: createNodeWorkspaceRepository(), records: new SqliteReviewRecords(db), actionQuestions: new SqliteMissionControlAuditSearch(db), indexer, gitRepoPath: null, now: () => NOW });
    const allowlist = [{ name: "ws", canonicalPath: realpathSync(ws.root) }];
    const writeService = new FileWriteService({ pathSafety: new PathSafety(allowlist, createNodeFileIo().reader, NO_PROTECTED_PATHS), io: createNodeFileIo(), auditFilePath: path.join(ws.root, "audit.jsonl") });
    app = new Hono<Vars>();
    app.use("*", async (c, next) => {
      c.set("reviewGatherer", gatherer);
      c.set("fileWriteService", writeService);
      c.set("filesAllowlist", allowlist);
      c.set("fileIo", createNodeFileIo());
      c.set("protectedPaths", NO_PROTECTED_PATHS);
      if (identity) {
        const set = c.set.bind(c) as (key: string, value: unknown) => void;
        set("seatCredentialEnforce", parseSeatCredentialEnforce(identity.enforce ? "review.freeze" : "").routes);
        set("seatCredentialAnswer", identity.answer);
        set("heldBearerTokens", ["test-bearer"]);
      }
      await next();
    });
    app.route("/api/review", reviewRoutes(nodeReviewFiles));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(ws.root, { recursive: true, force: true });
  });

  function approvedSlice(name: string): string {
    const dir = writeFixtureSlice(ws, "release-t", name, {
      id: `OPR.T.${name}`,
      intent: "Founder words.",
      prd: { miniReqs: ["one thing"], proofContract: ["a screenshot"] },
      approvedBy: "founder-delegate@host",
      approvedAt: NOW,
    });
    insertApproveAudit(`OPR.T.${name}`, `release-t/slices/${name}`);
    return dir;
  }

  function freeze(name: string) {
    return app.request("/api/review/freeze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "slice", name, actor: "approver@host" }),
    });
  }

  it("refuses an ambiguous freeze before writing either mission", async () => {
    for (const mission of ["one", "two"]) writeFixtureSlice(ws, mission, "shared", { id: `OPR.${mission}`, approvedBy: "founder@host", approvedAt: NOW });
    const snapshot = (dir: string): [string, string][] => fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? [[path.relative(ws.root, full), "<directory>"] as [string, string], ...snapshot(full)] : [[path.relative(ws.root, full), fs.readFileSync(full).toString("base64")] as [string, string]];
    });
    const before = snapshot(ws.root);
    expect(fs.existsSync(path.join(ws.root, "audit.jsonl"))).toBe(false);
    const response = await freeze("shared");
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "slice_name_ambiguous", name: "shared", missions: ["one", "two"] });
    expect(snapshot(ws.root)).toEqual(before);
    expect(fs.existsSync(path.join(ws.root, "audit.jsonl"))).toBe(false);
  });

  it("freezes a duplicate slice only under the named mission", async () => {
    for (const mission of ["one", "two"]) {
      const dir = writeFixtureSlice(ws, mission, "shared", { id: `OPR.${mission}`, approvedBy: "founder@host", approvedAt: NOW });
      insertApproveAudit(`OPR.${mission}`, `${mission}/slices/shared`);
      writeFullGateSet(dir, "shared", "cand");
    }
    const response = await app.request("/api/review/freeze", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ scope: "slice", name: "shared", mission: "two", actor: "approver@host" }) });
    expect(response.status).toBe(200);
    expect(fs.readdirSync(ws.sliceDir("one", "shared")).filter((name) => name.endsWith(".html"))).toEqual([]);
    expect(fs.readdirSync(ws.sliceDir("two", "shared")).filter((name) => name.endsWith(".html"))).toHaveLength(1);
  });

  // P21 I5 — review freeze is a founder-visible surface (the hill-climb): resolveActorWithDeferral.
  function freezeAs(name: string, session: string, bodyActor?: string) {
    return app.request("/api/review/freeze", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": session },
      body: JSON.stringify({ scope: "slice", name, ...(bodyActor !== undefined ? { actor: bodyActor } : {}) }),
    });
  }
  function lastAuditRow(): { actor: string; identity_provenance: string | null } {
    const lines = fs.readFileSync(path.join(ws.root, "audit.jsonl"), "utf8").trim().split("\n");
    return JSON.parse(lines[lines.length - 1]!) as { actor: string; identity_provenance: string | null };
  }

  it.each([
    { name: "unproven header", enforce: true, answer: { kind: "absent" }, headers: { "X-OpenRig-Session": "me@rig" }, status: 403, actor: null },
    { name: "other credential", enforce: true, answer: { kind: "seat", sessionName: "other@rig" }, headers: { "X-OpenRig-Session": "me@rig" }, status: 403, actor: null },
    // workspaces-06u5 (C3): a trusted peer's headerless body actor acts as claimed:v1 with no held bearer; only a request naming no
    // actor at all is refused 400. "held bearer" became "a stale bearer is ignored": there is no bearer to hold.
    { name: "headerless body actor", enforce: true, answer: { kind: "absent" }, headers: {}, status: 200, actor: "other@rig" },
    { name: "no actor at all", enforce: true, answer: { kind: "absent" }, headers: {}, status: 400, actor: null, omitActor: true },
    { name: "proven header wins", enforce: true, answer: { kind: "seat", sessionName: "me@rig" }, headers: { "X-OpenRig-Session": "me@rig" }, status: 200, actor: "me@rig" },
    { name: "a stale bearer is ignored", enforce: true, answer: { kind: "absent" }, headers: { Authorization: "Bearer test-bearer" }, status: 200, actor: "other@rig" },
    { name: "label mode", enforce: false, answer: { kind: "absent" }, headers: {}, status: 200, actor: "other@rig" },
  ] as { name: string; enforce: boolean; answer: { kind: string; sessionName?: string }; headers: Record<string, string>; status: number; actor: string | null; omitActor?: boolean }[])("credential boundary: $name", async ({ enforce, answer, headers, status, actor, omitActor }) => {
    identity = { enforce, answer };
    const dir = approvedSlice("50-identity");
    writeFullGateSet(dir, "50-identity", "cand50");
    const requestHeaders = new Headers({ "Content-Type": "application/json" });
    for (const [key, value] of Object.entries(headers)) if (typeof value === "string") requestHeaders.set(key, value);
    const res = await app.request("/api/review/freeze", {
      method: "POST", headers: requestHeaders,
      body: JSON.stringify({ scope: "slice", name: "50-identity", ...(omitActor ? {} : { actor: "other@rig" }) }),
    });
    expect(res.status).toBe(status);
    if (actor === null) {
      expect((await res.json()) as { error: string }).toMatchObject({ error: status === 400 ? "actor_required" : "seat_credential_required" });
      expect(fs.readdirSync(dir).filter((name) => name.endsWith(".html"))).toEqual([]);
      expect(fs.existsSync(path.join(ws.root, "audit.jsonl"))).toBe(false);
    } else {
      expect(fs.readdirSync(dir).filter((name) => name.endsWith(".html"))).toHaveLength(1);
      expect(lastAuditRow()).toMatchObject({ actor, identity_provenance: actor === "me@rig" ? "seat-credential:v1" : "claimed:v1" });
    }
  });

  it.each([false, true])("freeze brief write follows the same acting identity (proven=%s)", async (proven) => {
    identity = { enforce: true, answer: proven ? { kind: "seat", sessionName: "me@rig" } : { kind: "absent" } };
    const dir = approvedSlice("51-brief");
    writeFullGateSet(dir, "51-brief", "cand51");
    const briefPath = path.join(ws.missionDir("release-t"), "MISSION_BRIEF.md");
    const brief = "# Brief\n\n## What & why\n\nIntent\n\n## Building\n\nold\n\n## Progress\n\nold\n\n## Proven\n\nold\n\n## Needs you\n\nold\n\n## Pointers\n\nkeep\n";
    fs.writeFileSync(briefPath, brief);
    const res = await app.request("/api/review/freeze", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "me@rig" },
      body: JSON.stringify({ scope: "slice", name: "51-brief", actor: "other@rig" }),
    });
    expect(res.status).toBe(proven ? 200 : 403);
    if (!proven) {
      expect(fs.readFileSync(briefPath, "utf8")).toBe(brief);
      expect(fs.readdirSync(dir).filter((name) => name.endsWith(".html"))).toEqual([]);
      expect(fs.existsSync(path.join(ws.root, "audit.jsonl"))).toBe(false);
    } else {
      expect(await res.json()).toMatchObject({ briefWrite: "spine updated" });
      expect(fs.readFileSync(briefPath, "utf8")).not.toBe(brief);
      const rows = fs.readFileSync(path.join(ws.root, "audit.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { actor: string; identity_provenance: string });
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => [row.actor, row.identity_provenance])).toEqual([["me@rig", "seat-credential:v1"], ["me@rig", "seat-credential:v1"]]);
    }
  });

  it("freeze — header present derives the actor + stamps the audit identity_provenance transport:v1", async () => {
    const dir = approvedSlice("40-id");
    writeFullGateSet(dir, "40-id", "cand40");
    const res = await freezeAs("40-id", "cli@host");
    expect(res.status).toBe(200);
    const row = lastAuditRow();
    expect(row.actor).toBe("cli@host");
    expect(row.identity_provenance).toBe("transport:v1");
  });

  it("freeze — header present + differing body actor → wire supersedes (actor cli@host, transport:v1); 409 retired", async () => {
    const dir = approvedSlice("41-id");
    writeFullGateSet(dir, "41-id", "cand41");
    const res = await freezeAs("41-id", "cli@host", "mallory@host"); // body mallory@host superseded by the wire
    expect(res.status).toBe(200);
    const row = lastAuditRow();
    expect(row.actor).toBe("cli@host");
    expect(row.identity_provenance).toBe("transport:v1");
  });

  it("freeze — header absent records the body actor CLAIMED-era (identity_provenance null, never-break)", async () => {
    const dir = approvedSlice("42-id");
    writeFullGateSet(dir, "42-id", "cand42");
    const res = await freeze("42-id"); // no header, body actor approver@host (the UI deferral path)
    expect(res.status).toBe(200);
    const row = lastAuditRow();
    expect(row.actor).toBe("approver@host");
    // PM pin: the deferral records the DECLARED claimed-era variant `claimed:v1`, never null.
    expect(row.identity_provenance).toBe("claimed:v1");
  });

  it("freeze — header absent + no body actor → 400", async () => {
    const dir = approvedSlice("43-id");
    writeFullGateSet(dir, "43-id", "cand43");
    const res = await app.request("/api/review/freeze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "slice", name: "43-id" }),
    });
    expect(res.status).toBe(400);
  });

  it("writes exactly one self-contained HTML file: inlined images, video by LINK with poster, no video bytes, no external fetches", async () => {
    const dir = approvedSlice("30-freeze");
    // A tiny valid PNG + a "video" file + its poster, referenced from PROOF.md.
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    writeFileSync(path.join(dir, "proof", "shot.png"), png);
    writeFileSync(path.join(dir, "proof", "walk.mp4"), Buffer.alloc(4096, 7));
    writeFileSync(path.join(dir, "proof", "walk.png"), png);
    writeFileSync(path.join(dir, "PROOF.md"), "# Proof\n\n![shot](proof/shot.png)\n\n<video src=\"proof/walk.mp4\"></video>\n");
    writeFullGateSet(dir, "30-freeze", "cand9");

    const res = await freeze("30-freeze");
    expect(res.status).toBe(200);
    const body = await jsonOf<FreezeResponse>(res);
    expect(body.ok).toBe(true);
    expect(body.alreadyFrozen).toBe(false);

    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".html"));
    expect(files).toHaveLength(1);
    expect(files[0]).toBe("REVIEW-OPR.T.30-freeze-2026-07-04.html");
    const html = fs.readFileSync(path.join(dir, files[0]!), "utf8");
    expect(html).toContain("data:image/png;base64,"); // images inlined
    expect(html).toContain('href="proof/walk.mp4"'); // video by link
    expect(html).not.toContain(Buffer.alloc(64, 7).toString("base64").slice(0, 40)); // no video bytes
    expect(html).not.toMatch(/src="https?:/); // no external fetches
    expect(html).not.toMatch(/href="https?:/);
    expect(html).toContain('class="locked"'); // verified proof-lock stamp renders solid
    expect(html).toContain("proof-lock (done)");
    expect(html).toContain("CLEAR"); // verbatim verdict tokens survive into the export
    // The one structure, statically mirrored — no superseded section survives.
    expect(html).toContain("<h2>Intent</h2>");
    expect(html).toContain("<h2>Plan</h2>");
    expect(html).toContain("<h2>Delivered</h2>");
    expect(html).not.toContain("Requirements (concise)");
    expect(html).not.toContain("item join");
    expect(html).not.toContain("<h2>Acceptance</h2>");
  });

  it("re-invoking for the same approval is idempotent — one file, no rewrite, alreadyFrozen=true", async () => {
    approvedSlice("31-idem");
    const first = await jsonOf<FreezeResponse>(await freeze("31-idem"));
    expect(first.alreadyFrozen).toBe(false);
    const statBefore = fs.statSync(first.path!);
    const second = await jsonOf<FreezeResponse>(await freeze("31-idem"));
    expect(second.ok).toBe(true);
    expect(second.alreadyFrozen).toBe(true);
    expect(fs.statSync(first.path!).mtimeMs).toBe(statBefore.mtimeMs); // frozen exports never rewritten
  });

  it("recomposition (GET) after freeze never rewrites the frozen file", async () => {
    approvedSlice("32-recompose");
    const { path: frozen } = await jsonOf<FreezeResponse>(await freeze("32-recompose"));
    const before = fs.statSync(frozen!).mtimeMs;
    await app.request("/api/review/slice/32-recompose");
    await app.request("/api/review/slice/32-recompose");
    expect(fs.statSync(frozen!).mtimeMs).toBe(before);
  });

  it("409s a freeze with no approval stamp — the stamp is the only trigger", async () => {
    writeFixtureSlice(ws, "release-t", "33-unstamped", { intent: "i", prd: { miniReqs: ["m"] } });
    const res = await freeze("33-unstamped");
    expect(res.status).toBe(409);
    expect((await jsonOf<FreezeResponse>(res)).error).toBe("stamp_missing");
  });

  it("renders the UNVERIFIED stamp loudly when frontmatter claims approval with no audit row", async () => {
    // Approval stamp in frontmatter but NO matching mission_control_actions row.
    writeFixtureSlice(ws, "release-t", "34-unverified", {
      id: "OPR.T.34",
      intent: "i",
      prd: { miniReqs: ["m"] },
      approvedBy: "someone@host",
      approvedAt: NOW,
    });
    const res = await freeze("34-unverified");
    expect(res.status).toBe(200); // the freeze still renders — loudly labeled
    const { path: frozen } = await jsonOf<FreezeResponse>(res);
    const html = fs.readFileSync(frozen!, "utf8");
    expect(html).toContain("UNVERIFIED proof-lock (done) stamp");
    expect(html).not.toContain('class="locked"'); // never renders the verified banner
  });

  it("returns the structured allowlist error when the slice folder is outside every allowlist root", async () => {
    // Rebuild the app with an allowlist that does NOT cover the workspace.
    const otherRoot = fs.mkdtempSync(path.join(ws.root, "..", "other-"));
    const allowlist = [{ name: "elsewhere", canonicalPath: realpathSync(otherRoot) }];
    const writeService = new FileWriteService({ pathSafety: new PathSafety(allowlist, createNodeFileIo().reader, NO_PROTECTED_PATHS), io: createNodeFileIo(), auditFilePath: path.join(otherRoot, "audit.jsonl") });
    const narrowApp: Hono<Vars> = new Hono();
    narrowApp.use("*", async (c, next) => {
      c.set("reviewGatherer", gatherer);
      c.set("fileWriteService", writeService);
      c.set("filesAllowlist", allowlist);
      c.set("fileIo", createNodeFileIo());
      c.set("protectedPaths", NO_PROTECTED_PATHS);
      await next();
    });
    narrowApp.route("/api/review", reviewRoutes(nodeReviewFiles));
    approvedSlice("35-outside");
    const res = await narrowApp.request("/api/review/freeze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "slice", name: "35-outside", actor: "a@h" }),
    });
    expect(res.status).toBe(403);
    const body = await jsonOf<FreezeResponse>(res);
    expect(body.error).toBe("allowlist_missing");
    expect(body.hint).toContain("OPENRIG_FILES_ALLOWLIST");
    fs.rmSync(otherRoot, { recursive: true, force: true });
  });

  it("uses the route's own file port for freeze containment", async () => {
    const dir = approvedSlice("route-port");
    const allowlist = [{ name: "ws", canonicalPath: realpathSync(ws.root) }];
    const writeService = new FileWriteService({ pathSafety: new PathSafety(allowlist, createNodeFileIo().reader, NO_PROTECTED_PATHS), io: createNodeFileIo(), auditFilePath: path.join(ws.root, "audit.jsonl") });
    const routeApp: Hono<Vars> = new Hono();
    routeApp.use("*", async (c, next) => {
      c.set("reviewGatherer", gatherer);
      c.set("fileWriteService", writeService);
      c.set("filesAllowlist", allowlist);
      await next();
    });
    routeApp.route("/api/review", reviewRoutes({ ...nodeReviewFiles, realPath: () => { throw new Error("refused by route port"); } }));
    const res = await routeApp.request("/api/review/freeze", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "slice", name: "route-port", actor: "approver@host" }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(expect.objectContaining({ error: "allowlist_missing" }));
    expect(fs.readdirSync(dir).filter((name) => name.startsWith("REVIEW-"))).toEqual([]);
  });

  it("refuses freeze if the route file port was not supplied", async () => {
    const allowlist = [{ name: "ws", canonicalPath: realpathSync(ws.root) }];
    const writeService = new FileWriteService({ pathSafety: new PathSafety(allowlist, createNodeFileIo().reader, NO_PROTECTED_PATHS), io: createNodeFileIo(), auditFilePath: path.join(ws.root, "audit.jsonl") });
    const routeApp: Hono<Vars> = new Hono();
    routeApp.use("*", async (c, next) => { c.set("reviewGatherer", gatherer); c.set("fileWriteService", writeService); await next(); });
    routeApp.route("/api/review", reviewRoutes());
    const res = await routeApp.request("/api/review/freeze", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "slice", name: "any", actor: "approver@host" }),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "review_files_unavailable" });
  });

  // rev1 fixback at d6135921 — the slice-19 path-containment class: the frozen
  // export must NEVER inline content from outside the slice dir, whatever the
  // agent-authored markdown says.
  it("traversal media refs render the muted outside-slice branch and are NEVER inlined", async () => {
    const dir = approvedSlice("36-traversal");
    // A secret file OUTSIDE the slice dir (inside the workspace so it exists).
    const outside = path.join(ws.root, "outside-secret.png");
    const secret = Buffer.from("89504e470d0a1a0a5345435245545f4d41524b4552", "hex");
    writeFileSync(outside, secret);
    writeFileSync(
      path.join(dir, "PROOF.md"),
      "# Proof\n\n![t1](../../outside-secret.png)\n\n![t2](proof/sub/../../../../outside-secret.png)\n\n<video src=\"../../outside-secret.mp4\"></video>\n",
    );

    const res = await freeze("36-traversal");
    expect(res.status).toBe(200);
    const { path: frozen } = await jsonOf<FreezeResponse>(res);
    const html = fs.readFileSync(frozen!, "utf8");
    expect(html).not.toContain(secret.toString("base64").slice(0, 24)); // never inlined
    expect((html.match(/media outside slice dir/g) ?? []).length).toBe(3); // visible, per ref
    expect(html).not.toContain('href="../../outside-secret.mp4"'); // no escaping link either
  });

  it("a symlink inside the slice pointing outside is refused (realpath containment)", async () => {
    const dir = approvedSlice("37-symlink");
    const outside = path.join(ws.root, "outside-symlinked.png");
    const secret = Buffer.from("89504e470d0a1a0a53594d4c494e4b5f4d41524b", "hex");
    writeFileSync(outside, secret);
    fs.symlinkSync(outside, path.join(dir, "proof", "inside.png"));
    writeFileSync(path.join(dir, "PROOF.md"), "# Proof\n\n![s](proof/inside.png)\n");

    const { path: frozen } = await jsonOf<FreezeResponse>(await freeze("37-symlink"));
    const html = fs.readFileSync(frozen!, "utf8");
    expect(html).not.toContain(secret.toString("base64").slice(0, 24));
    expect(html).toContain("media outside slice dir");
  });

  it("404s an unknown slice and validates the request body", async () => {
    expect((await freeze("nope")).status).toBe(404);
    const bad = await app.request("/api/review/freeze", { method: "POST", body: "not json" });
    expect(bad.status).toBe(400);
  });
});
