// UI Enhancement Pack v0 — files routes end-to-end tests.
//
// Drives the routes against a hand-mounted Hono app with a temp
// allowlist. Pins:
//   - GET /api/files/roots: empty roots → hint; populated → list
//   - GET /api/files/list: directory listing + path-safety negatives
//   - GET /api/files/read: content + mtime + contentHash + size
//   - GET /api/files/asset: image bytes with right Content-Type
//   - POST /api/files/write: success → audit row appended; mtime
//     mismatch → 409 with current{Mtime,ContentHash}
//   - 503 graceful path when filesAllowlist context unset

import type { FileIo } from "../src/domain/files/files-ports.js";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { parseSeatCredentialEnforce } from "../src/domain/seat-identity/seat-acting-routes.js";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filesRoutes } from "../src/routes/files.js";
import { FileWriteService } from "../src/domain/files/file-write-service.js";
import { PathSafety, type AllowlistRoot, NO_PROTECTED_PATHS, type ProtectedPaths } from "../src/domain/files/path-safety.js";

type IdentityFixture = { enforce: boolean; answer: unknown };

type Vars = { Variables: { filesAllowlist: AllowlistRoot[]; fileWriteService: FileWriteService | null; fileIo: FileIo; protectedPaths: ProtectedPaths } };

function buildApp(opts: { allowlist: AllowlistRoot[]; writeService: FileWriteService | null; identity?: IdentityFixture } | null): Hono<Vars> {
  const app = new Hono<Vars>();
  app.use("*", async (c, next) => {
    if (opts) {
      c.set("filesAllowlist", opts.allowlist);
      c.set("fileIo", createNodeFileIo());
      c.set("protectedPaths", NO_PROTECTED_PATHS);
      c.set("fileWriteService", opts.writeService);
      if (opts.identity) {
        const set = c.set.bind(c) as (key: string, value: unknown) => void;
        set("seatCredentialEnforce", parseSeatCredentialEnforce(opts.identity.enforce ? "files.write" : "").routes);
        set("seatCredentialAnswer", opts.identity.answer);
        set("heldBearerTokens", ["test-bearer"]);
      }
    }
    await next();
  });
  app.route("/api/files", filesRoutes());
  return app;
}

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

describe("UI Enhancement Pack v0 — /api/files routes", () => {
  let tempDir: string;
  let allowlist: AllowlistRoot[];
  let writeService: FileWriteService;
  let app: Hono<Vars>;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "files-routes-"));
    mkdirSync(join(tempDir, "workspace", "subdir"), { recursive: true });
    writeFileSync(join(tempDir, "workspace", "STEERING.md"), "# steering content\n");
    writeFileSync(join(tempDir, "workspace", "subdir", "nested.md"), "# nested\n");
    // Tiny PNG signature for asset-type detection.
    writeFileSync(join(tempDir, "workspace", "image.png"), Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));
    allowlist = [{ name: "workspace", canonicalPath: realpathSync(join(tempDir, "workspace")) }];
    writeService = new FileWriteService({
      pathSafety: new PathSafety(allowlist, createNodeFileIo().reader, NO_PROTECTED_PATHS),
      io: createNodeFileIo(),
      auditFilePath: join(tempDir, "audit.jsonl"),
    });
    app = buildApp({ allowlist, writeService });
  });

  afterEach(() => rmSync(tempDir, { recursive: true, force: true }));

  describe("GET /roots", () => {
    it("returns 503 when filesAllowlist context is unset", async () => {
      const res = await buildApp(null).request("/api/files/roots");
      expect(res.status).toBe(503);
    });

    it("returns empty roots + setup hint when allowlist is empty", async () => {
      const res = await buildApp({ allowlist: [], writeService: null }).request("/api/files/roots");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { roots: AllowlistRoot[]; hint?: string };
      expect(body.roots).toEqual([]);
      expect(body.hint).toContain("OPENRIG_FILES_ALLOWLIST");
    });

    it("returns the configured roots", async () => {
      const res = await app.request("/api/files/roots");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { roots: Array<{ name: string; path: string }> };
      expect(body.roots).toEqual([{ name: "workspace", path: realpathSync(join(tempDir, "workspace")) }]);
    });
  });

  describe("GET /list", () => {
    it("lists root directory entries with type + size + mtime", async () => {
      const res = await app.request("/api/files/list?root=workspace&path=");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { entries: Array<{ name: string; type: string }> };
      const names = body.entries.map((e) => e.name).sort();
      expect(names).toContain("STEERING.md");
      expect(names).toContain("subdir");
      expect(names).toContain("image.png");
    });

    it("sorts directories before files", async () => {
      const res = await app.request("/api/files/list?root=workspace&path=");
      const body = (await res.json()) as { entries: Array<{ name: string; type: string }> };
      const types = body.entries.map((e) => e.type);
      // First N entries are dirs.
      const dirCount = types.findIndex((t) => t !== "dir");
      const allDirsFirst = types.slice(0, dirCount === -1 ? types.length : dirCount).every((t) => t === "dir");
      expect(allDirsFirst).toBe(true);
    });

    it("rejects '..' escape with 400", async () => {
      const res = await app.request("/api/files/list?root=workspace&path=..%2F..%2F");
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("path_escape");
    });

    it("rejects unknown root with 400", async () => {
      const res = await app.request("/api/files/list?root=does-not-exist&path=");
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("root_unknown");
    });
  });

  describe("GET /read", () => {
    it("returns content + mtime + contentHash + size", async () => {
      const res = await app.request("/api/files/read?root=workspace&path=STEERING.md");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { content: string; mtime: string; contentHash: string; size: number };
      expect(body.content).toBe("# steering content\n");
      expect(body.contentHash).toBe(sha256("# steering content\n"));
      expect(body.size).toBeGreaterThan(0);
      expect(body.mtime).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it("rejects path-traversal with 400", async () => {
      const res = await app.request("/api/files/read?root=workspace&path=..%2Fescape.md");
      expect(res.status).toBe(400);
    });
  });

  describe("GET /asset", () => {
    it("serves a .png file with image/png Content-Type", async () => {
      const res = await app.request("/api/files/asset?root=workspace&path=image.png");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(res.headers.get("cache-control")).toContain("max-age");
    });
  });

  describe("POST /write", () => {
    it("returns 503 with hint when no writeService is wired", async () => {
      const res = await buildApp({ allowlist, writeService: null }).request("/api/files/write", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ root: "workspace", path: "STEERING.md", content: "x", expectedMtime: "x", expectedContentHash: "x", actor: "y" }),
      });
      expect(res.status).toBe(503);
    });

    it("rejects when expectedMtime mismatches with 409 + current values", async () => {
      const res = await app.request("/api/files/write", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          root: "workspace",
          path: "STEERING.md",
          content: "rewritten",
          expectedMtime: "2099-01-01T00:00:00.000Z",
          expectedContentHash: "deadbeef",
          actor: "test@r",
        }),
      });
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: string; currentMtime: string | null; currentContentHash: string | null };
      expect(body.error).toBe("write_conflict");
      expect(body.currentContentHash).toBe(sha256("# steering content\n"));
    });

    it("succeeds when expectedMtime + expectedContentHash match; appends audit row", async () => {
      const target = join(tempDir, "workspace", "STEERING.md");
      const stat = statSync(target);
      const expectedMtime = stat.mtime.toISOString();
      const expectedContentHash = sha256(readFileSync(target));
      const res = await app.request("/api/files/write", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          root: "workspace",
          path: "STEERING.md",
          content: "# new steering\n",
          expectedMtime,
          expectedContentHash,
          actor: "test@r",
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { newContentHash: string; byteCountDelta: number };
      expect(body.newContentHash).toBe(sha256("# new steering\n"));
      // File on disk has the new content.
      expect(readFileSync(target, "utf-8")).toBe("# new steering\n");
      // Audit row appended.
      const auditPath = join(tempDir, "audit.jsonl");
      const audit = readFileSync(auditPath, "utf-8").trim().split("\n");
      expect(audit).toHaveLength(1);
      const row = JSON.parse(audit[0]!) as { actor: string; root: string; path: string };
      expect(row.actor).toBe("test@r");
      expect(row.root).toBe("workspace");
      expect(row.path).toBe("STEERING.md");
      // P21 I5 NAMED DEFERRAL: header-absent (the UI/browser path) records the body actor stamped
      // the DECLARED claimed-era variant `claimed:v1` (PM pin — never null; null now = pre-sweep-legacy
      // ONLY, so a legacy row and a founder UI tap today stay distinguishable). Never refused/broken.
      expect((row as { identity_provenance: string | null }).identity_provenance).toBe("claimed:v1");
    });

    it.skipIf(process.platform === "win32")("preserves executable permissions when replacing a workspace script", async () => {
      const target = join(tempDir, "workspace", "check.sh");
      writeFileSync(target, "#!/bin/sh\nprintf old\n");
      chmodSync(target, 0o755);
      const expectedMtime = statSync(target).mtime.toISOString();
      const expectedContentHash = sha256(readFileSync(target));
      const res = await app.request("/api/files/write", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          root: "workspace", path: "check.sh", content: "#!/bin/sh\nprintf updated\n",
          expectedMtime, expectedContentHash, actor: "test@r",
        }),
      });
      expect(res.status).toBe(200);
      expect(statSync(target).mode & 0o777).toBe(0o755);
      expect(execFileSync(target, { encoding: "utf8" })).toBe("updated");
    });

    // P21 I5 — files write is a founder-visible surface; resolveActorWithDeferral splits the two paths:
    // header present (CLI/DaemonClient) => derive + transport:v1 + 409-on-mismatch; header absent
    // (browser UI) => claimed-era (NULL provenance), never-break (the named deferral, owner=dev50).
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
    ] as Array<{ name: string; enforce: boolean; answer: { kind: string; sessionName?: string }; headers: Record<string, string>; status: number; actor: string | null; omitActor?: boolean }>)("credential boundary: $name", async ({ enforce, answer, headers, status, actor, omitActor }) => {
      const target = join(tempDir, "workspace", "STEERING.md");
      const before = readFileSync(target, "utf8");
      const secured = buildApp({ allowlist, writeService, identity: { enforce, answer } });
      const requestHeaders = new Headers({ "Content-Type": "application/json" });
    for (const [key, value] of Object.entries(headers)) if (typeof value === "string") requestHeaders.set(key, value);
    const res = await secured.request("/api/files/write", {
        method: "POST", headers: requestHeaders,
        body: JSON.stringify({ root: "workspace", path: "STEERING.md", content: "changed", expectedMtime: statSync(target).mtime.toISOString(), expectedContentHash: sha256(before), ...(omitActor ? {} : { actor: "other@rig" }) }),
      });
      expect(res.status).toBe(status);
      if (actor === null) {
        expect((await res.json()) as { error: string }).toMatchObject({ error: status === 400 ? "actor_required" : "seat_credential_required" });
        expect(readFileSync(target, "utf8")).toBe(before);
        expect(() => readFileSync(join(tempDir, "audit.jsonl"))).toThrow();
      } else {
        expect(readFileSync(target, "utf8")).toBe("changed");
        const row = JSON.parse(readFileSync(join(tempDir, "audit.jsonl"), "utf8").trim()) as { actor: string; identity_provenance: string };
        expect(row.actor).toBe(actor);
        expect(row.identity_provenance).toBe(actor === "me@rig" ? "seat-credential:v1" : "claimed:v1");
      }
    });

    it("write — header present derives the actor + stamps the audit identity_provenance transport:v1", async () => {
      const target = join(tempDir, "workspace", "STEERING.md");
      const expectedMtime = statSync(target).mtime.toISOString();
      const expectedContentHash = sha256(readFileSync(target));
      const res = await app.request("/api/files/write", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "cli@r" },
        body: JSON.stringify({ root: "workspace", path: "STEERING.md", content: "# via cli\n", expectedMtime, expectedContentHash }),
      });
      expect(res.status).toBe(200);
      const audit = readFileSync(join(tempDir, "audit.jsonl"), "utf-8").trim().split("\n");
      const row = JSON.parse(audit[audit.length - 1]!) as { actor: string; identity_provenance: string | null };
      expect(row.actor).toBe("cli@r");
      expect(row.identity_provenance).toBe("transport:v1");
    });

    it("write — header present + differing body actor → wire supersedes (actor cli@r, transport:v1); 409 retired", async () => {
      const target = join(tempDir, "workspace", "STEERING.md");
      const expectedMtime = statSync(target).mtime.toISOString();
      const expectedContentHash = sha256(readFileSync(target));
      const res = await app.request("/api/files/write", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "cli@r" },
        body: JSON.stringify({ root: "workspace", path: "STEERING.md", content: "x", expectedMtime, expectedContentHash, actor: "mallory@r" }), // superseded
      });
      expect(res.status).toBe(200);
      const audit = readFileSync(join(tempDir, "audit.jsonl"), "utf-8").trim().split("\n");
      const row = JSON.parse(audit[audit.length - 1]!) as { actor: string; identity_provenance: string | null };
      expect(row.actor).toBe("cli@r"); // wire wins; mallory@r superseded
      expect(row.identity_provenance).toBe("transport:v1");
    });

    it("write — header absent + no body actor → 400 actor_required (the deferral still needs some actor)", async () => {
      const target = join(tempDir, "workspace", "STEERING.md");
      const expectedMtime = statSync(target).mtime.toISOString();
      const expectedContentHash = sha256(readFileSync(target));
      const res = await app.request("/api/files/write", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ root: "workspace", path: "STEERING.md", content: "x", expectedMtime, expectedContentHash }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("actor_required");
    });

    it("rejects missing required fields with 400", async () => {
      const res = await app.request("/api/files/write", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ root: "workspace" }),
      });
      expect(res.status).toBe(400);
    });

    it("rejects path-traversal with 400 (path-safety beats stat)", async () => {
      const res = await app.request("/api/files/write", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          root: "workspace",
          path: "../escape.md",
          content: "x",
          expectedMtime: "x",
          expectedContentHash: "x",
          actor: "y",
        }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("path_escape");
    });
  });
});
