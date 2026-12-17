import { nodePluginDiscoveryFiles } from "../src/adapters/node-plugin-discovery-files.js";
// workspaces-lxf5 R5: every loopback write now needs the terminal token, so a file route that served the token file to a caller would
// hand it every write. The file, plugin and skill routes refuse the instance's credential files under every root, compared by real path,
// for reads and writes: the terminal token, the activity hook token, the activity endpoint file (it carries the hook token), the
// paired host tokens folder, and the daemon database with each SQLite sidecar (review F2: sessions.resume_token is a credential at
// rest). An ordinary file beside them still reads (the positive control).
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { FileWriteService } from "../src/domain/files/file-write-service.js";
import type { FileIo } from "../src/domain/files/files-ports.js";
import { FilePathSafetyError, NO_PROTECTED_PATHS, PathSafety, type AllowlistRoot, type ProtectedPaths } from "../src/domain/files/path-safety.js";
import { instanceCredentialPaths, RelativeInstanceLocationError } from "../src/domain/instance-credential-paths.js";
import { PluginDiscoveryService } from "../src/domain/plugin-discovery-service.js";
import { SkillLibraryDiscoveryService } from "../src/domain/skill/skill-library-discovery.js";
import { nodeSkillLibraryFiles } from "../src/adapters/node-skill-library-files.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { filesRoutes } from "../src/routes/files.js";
import { pluginsRoutes } from "../src/routes/plugins.js";
import { skillsRoutes } from "../src/routes/skills.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { systemClock } from "../src/adapters/system-clock.js";

/** The home's default database, every sidecar SQLite keeps beside it, and the ownership lock with its journal (workspaces-s4jl). */
const DATABASE_FILES = [
  "openrig.sqlite", "openrig.sqlite-wal", "openrig.sqlite-shm", "openrig.sqlite-journal", "openrig.sqlite.owner", "openrig.sqlite.owner-journal",
] as const;

/** Each credential the census found, as a path relative to the instance home. */
/** A file in each seat runtime home: a Codex seat's CODEX_HOME, and a Pi and an OMP seat's own login. */
const SEAT_HOME_FILES = ["codex-seats/impl@rig/auth.json", "state/pi/qa@rig/agent/auth.json", "state/omp/sec@rig/agent/models.json", "state/pda/ops@rig/outbox.log"] as const;

/** Each credential the census found, as a path relative to the instance home. */
const CREDENTIALS = ["terminal-token", "activity-hook-token", "activity-endpoint.json", "secrets/host-peer.token", ...DATABASE_FILES, ...SEAT_HOME_FILES] as const;

interface FilesVars { Variables: { filesAllowlist: AllowlistRoot[]; fileWriteService: FileWriteService | null; fileIo: FileIo; protectedPaths: ProtectedPaths } }

function codeOf(fn: () => unknown): string {
  try { fn(); } catch (e) { return e instanceof FilePathSafetyError ? e.code : `other:${String(e)}`; }
  return "resolved";
}

describe("workspaces-lxf5 R5: the instance's credential files are refused under every root", () => {
  let dir: string;
  let home: string;
  let workspace: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lxf5-r5-"));
    home = join(dir, "openrig-home");
    workspace = join(dir, "workspace");
    mkdirSync(join(home, "secrets"), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    for (const name of CREDENTIALS) {
      mkdirSync(dirname(join(home, name)), { recursive: true });
      writeFileSync(join(home, name), `secret-${name}`);
    }
    writeFileSync(join(home, "ordinary.md"), "# ordinary\n");
    symlinkSync(join(home, "terminal-token"), join(workspace, "token-link"));
    writeFileSync(join(workspace, "notes.md"), "# notes\n");
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const io = () => createNodeFileIo();
  const safetyOver = (roots: AllowlistRoot[]) => new PathSafety(roots, io().reader, instanceCredentialPaths(home, { legacyRiggedHome: join(dir, "legacy-rigged"), dbPath: null, transcriptsRoots: [] }));
  const homeRoot = (): AllowlistRoot[] => [{ name: "home", canonicalPath: realpathSync(home) }];

  it.each(CREDENTIALS)("%s, under a root that is the instance home, is refused for a read and for a write", (name) => {
    const safety = safetyOver(homeRoot());
    expect(codeOf(() => safety.resolveFile("home", name))).toBe("path_protected");
    expect(codeOf(() => safety.resolvePath("home", name))).toBe("path_protected");
  });

  it("the paired host tokens folder is refused as a directory, and a token not yet written in it is refused for a write", () => {
    const safety = safetyOver(homeRoot());
    expect(codeOf(() => safety.resolveDirectory("home", "secrets"))).toBe("path_protected");
    expect(codeOf(() => safety.resolvePath("home", "secrets/host-new.token"))).toBe("path_protected");
  });

  it("a link to the terminal token, under a root that holds both the link and the token, is refused by its real path", () => {
    // A root that also holds the instance home (a user's whole home folder, say) keeps the link inside the root, so the path rules
    // pass it; only the real-path comparison with the protected file refuses it.
    const safety = safetyOver([{ name: "all", canonicalPath: realpathSync(dir) }]);
    expect(codeOf(() => safety.resolveFile("all", "workspace/token-link"))).toBe("path_protected");
    expect(codeOf(() => safety.resolvePath("all", "workspace/token-link"))).toBe("path_protected");
    // Under a root that does not hold the home, the same link is already refused as an escape, before the protected paths are read.
    expect(codeOf(() => safetyOver([{ name: "ws", canonicalPath: realpathSync(workspace) }]).resolveFile("ws", "token-link"))).toBe("path_escape");
  });

  it("a protected file named through a linked alias of the home is still refused (each protected path is compared by its real path)", () => {
    const alias = join(dir, "home-alias");
    symlinkSync(home, alias);
    const safety = new PathSafety(homeRoot(), io().reader, instanceCredentialPaths(alias, { legacyRiggedHome: join(dir, "legacy-rigged"), dbPath: null, transcriptsRoots: [] }));
    expect(codeOf(() => safety.resolveFile("home", "terminal-token"))).toBe("path_protected");
  });

  it("a database the daemon opens outside the home is refused with each sidecar; with no database named it resolves", () => {
    // OPENRIG_DB / db.path may put the database anywhere; a root that holds it (here one over the whole test folder) must not serve it.
    const data = join(dir, "data");
    mkdirSync(data);
    const names = ["custom.sqlite", "custom.sqlite-wal", "custom.sqlite-shm", "custom.sqlite-journal", "custom.sqlite.owner", "custom.sqlite.owner-journal"];
    for (const name of names) writeFileSync(join(data, name), `secret-${name}`);
    const all: AllowlistRoot[] = [{ name: "all", canonicalPath: realpathSync(dir) }];
    const configured = new PathSafety(all, io().reader, instanceCredentialPaths(home, { legacyRiggedHome: join(dir, "legacy-rigged"), dbPath: join(data, "custom.sqlite"), transcriptsRoots: [] }));
    for (const name of names) expect(codeOf(() => configured.resolveFile("all", `data/${name}`)), name).toBe("path_protected");
    expect(codeOf(() => configured.resolveFile("all", "openrig-home/openrig.sqlite-wal"))).toBe("path_protected");
    for (const none of [null, ":memory:", ""]) {
      const unnamed = new PathSafety(all, io().reader, instanceCredentialPaths(home, { legacyRiggedHome: join(dir, "legacy-rigged"), dbPath: none, transcriptsRoots: [] }));
      expect(codeOf(() => unnamed.resolveFile("all", "data/custom.sqlite")), String(none)).toBe("resolved");
    }
  });

  // workspaces-70be (lxf5 residual R6): a pane transcript holds a seat's full terminal output. The home's default transcripts folder
  // is refused with no folder named; each folder the caller names (a configured transcripts.path, the legacy fallback) is refused as
  // a folder, for a read, a write and a listing, and a file beside it still resolves.
  it("70be: the home's transcripts folder and each named transcripts root are refused; a file beside them resolves", () => {
    const configured = join(dir, "panes");
    const legacy = join(dir, "legacy", ".rigged", "transcripts");
    for (const file of [join(home, "transcripts", "rig", "qa.log"), join(configured, "rig", "impl.log"), join(legacy, "rig", "sec.log")]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "secret-pane-output\n");
    }
    writeFileSync(join(dir, "beside.md"), "# beside\n");
    const all: AllowlistRoot[] = [{ name: "all", canonicalPath: realpathSync(dir) }];
    const named = new PathSafety(all, io().reader, instanceCredentialPaths(home, { legacyRiggedHome: join(dir, "legacy-rigged"), dbPath: null, transcriptsRoots: [configured, legacy] }));
    for (const rel of ["openrig-home/transcripts/rig/qa.log", "panes/rig/impl.log", "legacy/.rigged/transcripts/rig/sec.log"]) {
      expect(codeOf(() => named.resolveFile("all", rel)), rel).toBe("path_protected");
      expect(codeOf(() => named.resolvePath("all", rel)), rel).toBe("path_protected");
    }
    for (const folder of ["openrig-home/transcripts", "panes", "panes/rig", "legacy/.rigged/transcripts"]) {
      expect(codeOf(() => named.resolvePath("all", folder)), folder).toBe("path_protected");
    }
    expect(named.resolveFile("all", "beside.md")).toBe(join(realpathSync(dir), "beside.md"));
    // With no root named only the home's default is refused: the named rows above die on a dropped root.
    const unnamed = new PathSafety(all, io().reader, instanceCredentialPaths(home, { legacyRiggedHome: join(dir, "legacy-rigged"), dbPath: null, transcriptsRoots: [""] }));
    expect(codeOf(() => unnamed.resolveFile("all", "openrig-home/transcripts/rig/qa.log"))).toBe("path_protected");
    expect(codeOf(() => unnamed.resolveFile("all", "panes/rig/impl.log"))).toBe("resolved");
    // An empty name is no folder: it names nothing, and must not become the working directory.
    const cwdRoot: AllowlistRoot[] = [{ name: "cwd", canonicalPath: realpathSync(process.cwd()) }];
    const emptyNamed = new PathSafety(cwdRoot, io().reader, instanceCredentialPaths(home, { legacyRiggedHome: join(dir, "legacy-rigged"), dbPath: null, transcriptsRoots: [""] }));
    expect(codeOf(() => emptyNamed.resolveFile("cwd", "package.json"))).toBe("resolved");
  });

  // workspaces-70be review F001: a relative location names a folder under some working directory the list cannot know (the daemon's
  // start folder), so it is refused rather than resolved against this process's cwd, which is what protected the wrong folder.
  it("70be F001: a relative database or transcripts root is refused with RelativeInstanceLocationError, never resolved against the cwd", () => {
    for (const [locations, location, value] of [
      [{ dbPath: "custom.sqlite", transcriptsRoots: [], legacyRiggedHome: join(dir, "legacy-rigged") }, "dbPath", "custom.sqlite"],
      [{ dbPath: null, transcriptsRoots: [join(dir, "panes"), "tx"], legacyRiggedHome: join(dir, "legacy-rigged") }, "transcriptsRoots", "tx"],
      [{ dbPath: null, transcriptsRoots: ["./panes"], legacyRiggedHome: join(dir, "legacy-rigged") }, "transcriptsRoots", "./panes"],
      [{ dbPath: null, transcriptsRoots: [], legacyRiggedHome: ".rigged" }, "legacyRiggedHome", ".rigged"],
    ] as const) {
      let thrown: unknown;
      try { instanceCredentialPaths(home, locations); } catch (error) { thrown = error; }
      expect(thrown, value).toBeInstanceOf(RelativeInstanceLocationError);
      expect(thrown, value).toMatchObject({ location, value });
    }
    // The home is a location too (70be F7).
    let homeThrown: unknown;
    try { instanceCredentialPaths("openrig-home", { legacyRiggedHome: join(dir, "legacy-rigged"), dbPath: null, transcriptsRoots: [] }); } catch (error) { homeThrown = error; }
    expect(homeThrown).toBeInstanceOf(RelativeInstanceLocationError);
    expect(homeThrown).toMatchObject({ location: "openrigHome", value: "openrig-home" });
    // Absolute names are listed as given (normalised), with no cwd read.
    const listed = instanceCredentialPaths(home, { legacyRiggedHome: join(dir, "legacy-rigged"), dbPath: join(dir, "data", "..", "custom.sqlite"), transcriptsRoots: [join(dir, "panes", ".")] });
    expect(listed.files).toContain(join(dir, "custom.sqlite"));
    expect(listed.folders).toContain(join(dir, "panes"));
  });

  // workspaces-70be N1: the legacy home's transcripts folder is in the list whatever the caller names, and it is its own entry, not one
  // of the named roots: with none named it is still there.
  it("70be N1: the legacy home's transcripts folder is listed when no transcripts root is named, and only under that home", () => {
    const listed = instanceCredentialPaths(home, { dbPath: null, transcriptsRoots: [], legacyRiggedHome: join(dir, "user", ".rigged") });
    expect(listed.folders).toContain(join(dir, "user", ".rigged", "transcripts"));
    expect(listed.folders.filter((folder) => folder.endsWith("transcripts"))).toEqual([join(home, "transcripts"), join(dir, "user", ".rigged", "transcripts")]);
  });

  it("positive control: an ordinary file beside them, and one under another root, still resolve", () => {
    expect(safetyOver(homeRoot()).resolveFile("home", "ordinary.md")).toBe(join(realpathSync(home), "ordinary.md"));
    expect(safetyOver([{ name: "ws", canonicalPath: realpathSync(workspace) }]).resolveFile("ws", "notes.md")).toBe(join(realpathSync(workspace), "notes.md"));
  });

  it("control: with no protected paths the same token file resolves (the refusal comes from the protected paths, not the path rules)", () => {
    const safety = new PathSafety(homeRoot(), io().reader, NO_PROTECTED_PATHS);
    expect(codeOf(() => safety.resolveFile("home", "terminal-token"))).toBe("resolved");
  });

  describe("through the routes", () => {
    const filesApp = (protectedPaths: ProtectedPaths | null) => {
      const roots = homeRoot();
      const writeService = new FileWriteService({ pathSafety: new PathSafety(roots, io().reader, protectedPaths ?? NO_PROTECTED_PATHS), io: io(), auditFilePath: join(dir, "audit.jsonl"), clock: systemClock });
      const app: Hono<FilesVars> = new Hono();
      app.use("*", async (c, next) => {
        c.set("filesAllowlist", roots);
        c.set("fileIo", io());
        if (protectedPaths) c.set("protectedPaths", protectedPaths);
        c.set("fileWriteService", writeService);
        await next();
      });
      app.route("/api/files", filesRoutes());
      return app;
    };

    it("70be: GET /api/files/list and /api/files/read refuse the transcripts folder under a root that is the instance home", async () => {
      mkdirSync(join(home, "transcripts", "rig"), { recursive: true });
      writeFileSync(join(home, "transcripts", "rig", "qa.log"), "secret-pane-output\n");
      const app = filesApp(instanceCredentialPaths(home, { legacyRiggedHome: join(dir, "legacy-rigged"), dbPath: null, transcriptsRoots: [] }));
      for (const url of ["/api/files/list?root=home&path=transcripts", `/api/files/read?root=home&path=${encodeURIComponent("transcripts/rig/qa.log")}`]) {
        const res = await app.request(url);
        const text = await res.text();
        expect(res.status, url).toBe(403);
        expect(JSON.parse(text), url).toMatchObject({ error: "path_protected" });
        expect(text).not.toContain("secret-");
      }
    });
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");

    it("GET /api/files/read and /asset refuse the terminal token with 403 path_protected; the ordinary file reads", async () => {
      const app = filesApp(instanceCredentialPaths(home, { legacyRiggedHome: join(dir, "legacy-rigged"), dbPath: null, transcriptsRoots: [] }));
      for (const route of ["read", "asset"]) {
        const res = await app.request(`/api/files/${route}?root=home&path=terminal-token`);
        expect(res.status).toBe(403);
        const text = await res.text();
        expect(JSON.parse(text)).toMatchObject({ error: "path_protected" });
        expect(text).not.toContain("secret-terminal-token");
      }
      expect((await app.request("/api/files/read?root=home&path=ordinary.md")).status).toBe(200);
    });

    it.each(DATABASE_FILES)("GET /api/files/read refuses %s with 403 path_protected and serves none of it", async (name) => {
      const res = await filesApp(instanceCredentialPaths(home, { legacyRiggedHome: join(dir, "legacy-rigged"), dbPath: null, transcriptsRoots: [] })).request(`/api/files/read?root=home&path=${name}`);
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(JSON.parse(text)).toMatchObject({ error: "path_protected" });
      expect(text).not.toContain(`secret-${name}`);
    });

    it.each(SEAT_HOME_FILES)("GET /api/files/read refuses %s with 403 path_protected and serves none of it", async (name) => {
      const res = await filesApp(instanceCredentialPaths(home, { legacyRiggedHome: join(dir, "legacy-rigged"), dbPath: null, transcriptsRoots: [] })).request(`/api/files/read?root=home&path=${encodeURIComponent(name)}`);
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(JSON.parse(text)).toMatchObject({ error: "path_protected" });
      expect(text).not.toContain(`secret-${name}`);
    });

    it.each(["codex-seats", "state/pi", "state/omp"])("GET /api/files/list refuses the seat runtime folder %s with 403", async (folder) => {
      expect((await filesApp(instanceCredentialPaths(home, { legacyRiggedHome: join(dir, "legacy-rigged"), dbPath: null, transcriptsRoots: [] })).request(`/api/files/list?root=home&path=${folder}`)).status).toBe(403);
    });

    it("GET /api/files/list refuses the host tokens folder with 403", async () => {
      const res = await filesApp(instanceCredentialPaths(home, { legacyRiggedHome: join(dir, "legacy-rigged"), dbPath: null, transcriptsRoots: [] })).request("/api/files/list?root=home&path=secrets");
      expect(res.status).toBe(403);
    });

    it("POST /api/files/write refuses the activity hook token with 403 and leaves it unchanged", async () => {
      const app = filesApp(instanceCredentialPaths(home, { legacyRiggedHome: join(dir, "legacy-rigged"), dbPath: null, transcriptsRoots: [] }));
      const res = await app.request("/api/files/write", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ root: "home", path: "activity-hook-token", content: "attacker", expectedMtime: "2099-01-01T00:00:00.000Z", expectedContentHash: sha("secret-activity-hook-token"), actor: "test@r" }),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: "path_protected" });
      expect((await app.request("/api/files/read?root=home&path=activity-hook-token")).status).toBe(403);
      expect(readFileSync(join(home, "activity-hook-token"), "utf8")).toBe("secret-activity-hook-token");
    });

    it("through the full app (createApp wires the protected paths into every request), the token is refused and the ordinary file reads", async () => {
      const db = createFullTestDb();
      try {
        const { app } = createTestApp(db, { protectedPaths: instanceCredentialPaths(home, { legacyRiggedHome: join(dir, "legacy-rigged"), dbPath: null, transcriptsRoots: [] }), appDeps: { filesAllowlist: homeRoot() } });
        const refused = await app.request("/api/files/read?root=home&path=terminal-token");
        expect(refused.status).toBe(403);
        expect(await refused.json()).toMatchObject({ error: "path_protected" });
        expect((await app.request("/api/files/read?root=home&path=ordinary.md")).status).toBe(200);
      } finally {
        db.close();
      }
    });

    it("the files routes fail closed (503) when the protected paths are not wired", async () => {
      expect((await filesApp(null).request("/api/files/read?root=home&path=ordinary.md")).status).toBe(503);
    });

    it("GET /api/skills/:id/files/read refuses a credential file inside a skill folder with 403", async () => {
      const shared = join(dir, "shared-skills");
      const skillDir = join(shared, "core", "s1");
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, "SKILL.md"), "# s1\n");
      writeFileSync(join(skillDir, "terminal-token"), "secret-in-skill");
      const service = new SkillLibraryDiscoveryService({ sharedSkillsDir: shared, filesAllowlist: [], files: nodeSkillLibraryFiles });
      const app: Hono<{ Variables: { skillLibraryDiscoveryService: SkillLibraryDiscoveryService; fileIo: FileIo; protectedPaths: ProtectedPaths } }> = new Hono();
      app.use("*", async (c, next) => {
        c.set("skillLibraryDiscoveryService", service);
        c.set("fileIo", io());
        c.set("protectedPaths", instanceCredentialPaths(skillDir, { legacyRiggedHome: join(dir, "legacy-rigged"), dbPath: null, transcriptsRoots: [] }));
        await next();
      });
      app.route("/api/skills", skillsRoutes());
      const id = encodeURIComponent("openrig-managed:core/s1");
      const refused = await app.request(`/api/skills/${id}/files/read?path=terminal-token`);
      expect(refused.status).toBe(403);
      expect((await app.request(`/api/skills/${id}/files/read?path=SKILL.md`)).status).toBe(200);
    });

    it("GET /api/plugins/:id/files/read refuses a credential file inside a plugin folder with 403", async () => {
      const pluginsDir = join(dir, "openrig-plugins");
      const pluginDir = join(pluginsDir, "p1");
      mkdirSync(join(pluginDir, ".claude-plugin"), { recursive: true });
      writeFileSync(join(pluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "p1", version: "1.0.0", description: "p1" }));
      writeFileSync(join(pluginDir, "README.md"), "# p1\n");
      writeFileSync(join(pluginDir, "activity-hook-token"), "secret-in-plugin");
      for (const sub of ["claude-cache", "codex-cache", "specs"]) mkdirSync(join(dir, sub), { recursive: true });
      const service = new PluginDiscoveryService({ processIdentity: { pid: process.pid, now: () => Date.now() }, files: nodePluginDiscoveryFiles, guardedRead: nodeGuardedReadOps, openrigPluginsDir: pluginsDir, claudeCacheDir: join(dir, "claude-cache"), codexCacheDir: join(dir, "codex-cache"), specLibraryDir: join(dir, "specs") });
      const app: Hono<{ Variables: { pluginDiscoveryService: PluginDiscoveryService; fileIo: FileIo; protectedPaths: ProtectedPaths } }> = new Hono();
      app.use("*", async (c, next) => {
        c.set("pluginDiscoveryService", service);
        c.set("fileIo", io());
        c.set("protectedPaths", instanceCredentialPaths(pluginDir, { legacyRiggedHome: join(dir, "legacy-rigged"), dbPath: null, transcriptsRoots: [] }));
        await next();
      });
      app.route("/api/plugins", pluginsRoutes());
      const refused = await app.request("/api/plugins/p1/files/read?path=activity-hook-token");
      expect(refused.status).toBe(403);
      expect((await app.request("/api/plugins/p1/files/read?path=README.md")).status).toBe(200);
    });
  });
});
