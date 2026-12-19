import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import type {} from "../../daemon/src/routes/app-context.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../../daemon/src/db/connection.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { SqlitePackageRepository as PackageRepository } from "../../daemon/src/adapters/sqlite-package-repository.js";
import { SqliteInstallRepository as InstallRepository, composePackageInstallService } from "../../daemon/src/adapters/sqlite-install-repository.js";
import { InstallEngine } from "../../daemon/src/domain/install-engine.js";
import { InstallVerifier } from "../../daemon/src/domain/install-verifier.js";
import { packagesRoutes } from "../../daemon/src/routes/packages.js";
import { SqliteRigEventLog } from "../../daemon/src/adapters/sqlite-rig-event-log.js";

const execute = promisify(execFile);
const entry = pathToFileURL(join(import.meta.dirname, "../src/commands/package.ts")).href;
const clientEntry = pathToFileURL(join(import.meta.dirname, "../src/client.ts")).href;
const tsx = pathToFileURL(join(import.meta.dirname, "../../../node_modules/tsx/dist/loader.mjs")).href;

describe("package commands from a directory different from the daemon", () => {
  const owned = mkdtempSync(join(tmpdir(), "openrig-package-cwd-"));
  const caller = join(owned, "caller");
  const packageDir = join(caller, "pkg");
  const db = createDb();
  let server: ReturnType<typeof serve>;
  let url: string;

  beforeAll(async () => {
    migrate(db, ALL_MIGRATIONS);
    mkdirSync(join(packageDir, "skills/helper"), { recursive: true });
    writeFileSync(join(packageDir, "package.yaml"), `schema_version: 1
name: caller-package
version: "1.0.0"
summary: Owned directory regression fixture
compatibility:
  runtimes: [claude-code]
exports:
  skills:
    - source: skills/helper
      name: helper
      supported_scopes: [project_shared]
      default_scope: project_shared
`);
    writeFileSync(join(packageDir, "skills/helper/SKILL.md"), "# Owned helper\n");
    const packageRepo = new PackageRepository(db);
    const installRepo = new InstallRepository(db);
    const fsOps = {
      readFile: (path: string) => readFileSync(path, "utf8"),
      writeFile: (path: string, content: string) => { writeFileSync(path, content); },
      exists: (path: string) => { try { readFileSync(path); return true; } catch { return false; } },
      mkdirp: (path: string) => { mkdirSync(path, { recursive: true }); },
      copyFile: (from: string, to: string) => { writeFileSync(to, readFileSync(from)); },
      deleteFile: (path: string) => { rmSync(path); },
    };
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const installEngine = new InstallEngine(installRepo, fsOps, eventBus);
    const installVerifier = new InstallVerifier(installRepo, packageRepo, fsOps);
    const packageInstallService = composePackageInstallService({ packageRepo, installRepo, installEngine, installVerifier, eventBus });
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("packageRepo", packageRepo);
      c.set("installRepo", installRepo);
      c.set("installEngine", installEngine);
      c.set("packageInstallService", packageInstallService);
      c.set("eventBus", eventBus);
      await next();
    });
    app.route("/api/packages", packagesRoutes);
    server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    if (!server.listening) await new Promise<void>(resolve => server.once("listening", resolve));
    url = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => { if (error) reject(error); else resolve(); }));
    db.close();
    rmSync(owned, { recursive: true, force: true });
  });

  async function run(args: string[], tempDir = process.env["TMPDIR"]): Promise<string> {
    // A real child has its own cwd: changing the parent's cwd would also change
    // the daemon resolver and hide precisely this regression.
    const script = `
      import { packageCommand } from ${JSON.stringify(entry)};
      import { DaemonClient } from ${JSON.stringify(clientEntry)};
      const command = packageCommand({
        lifecycleDeps: {
          exists: () => true,
          readFile: () => JSON.stringify({pid: process.pid, port: ${new URL(url).port}, host: "127.0.0.1", db: "owned", startedAt: new Date().toISOString()}),
          isProcessAlive: () => true,
          fetch: async () => ({ok: true}),
        },
        clientFactory: () => new DaemonClient(${JSON.stringify(url)}),
      });
      await command.parseAsync(${JSON.stringify(args)}, {from: "user"});
    `;
    const env: NodeJS.ProcessEnv = {
      PATH: process.env["PATH"],
      TMPDIR: tempDir,
      TSX_DISABLE_CACHE: "1",
      SystemRoot: process.env["SystemRoot"],
      OPENRIG_HOME: join(owned, "home"),
    };
    return (await execute(process.execPath, ["--import", tsx, "--input-type=module", "-e", script], {
      cwd: caller, env, timeout: 10_000,
    })).stdout;
  }

  it("runs package commands without populating the shared TypeScript cache", async () => {
    const cacheRoot = join(owned, "cache-probe");
    mkdirSync(cacheRoot);
    expect(await run(["validate", "./pkg"], cacheRoot)).toContain("Valid: caller-package");
    expect(readdirSync(cacheRoot).filter((entry) => entry.startsWith("tsx-"))).toEqual([]);
  });

  it("validates a relative package in the caller's directory", async () => {
    expect(await run(["validate", "./pkg"])).toContain("Valid: caller-package");
  });

  it("plans the default target in the caller's directory with an absolute source", async () => {
    const output = await run(["plan", packageDir]);
    expect(output).toContain(join(caller, ".claude/skills/helper/SKILL.md"));
  });

  it("installs a relative package into a relative caller-owned target", async () => {
    const output = await run(["install", "./pkg", "--target", "./destination"]);
    expect(output).toContain("Installed: caller-package");
    expect(readFileSync(join(caller, "destination/.claude/skills/helper/SKILL.md"), "utf8")).toBe("# Owned helper\n");
  });
});
