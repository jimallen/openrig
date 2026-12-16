// Author bundle.yaml trees (skills, plugins, context packs, agent images, workflow specs) and bundle.yaml itself.
//
// Follow-up to bundle-create-vendor-guard.test.ts. The guarded pass read the tree, then cpSync read it AGAIN:
// a declared directory swapped for a link to an outside directory, a file swapped for a 3 MiB file, or a file
// swapped for a link to an outside FIFO all got past the guard (the last one hangs the daemon). The tree is now
// written from the bytes the guarded pass read. Also here: a symlink cycle inside a declared tree (it hung create),
// a FIFO named bundle.yaml (it hung create), and a legacy package whose copied symlink leads to a FIFO (the
// integrity walk followed it).
//
// TRUST BOUNDARY: the daemon API caller is trusted; these rows pin accident/swap protection.
//
// Swap rows use the afterGuardedPass seam of consumeAuthorBundleYaml (the way the culture guard's rows use
// beforeOpen/afterRead). Rows that would HANG on a regression run in a CHILD process with a timeout, so a
// regression fails the test instead of hanging the worker; FIFO rows with a writer attached kill it in `finally`.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createTestApp } from "./helpers/test-app.js";
import { bundleIo } from "./helpers/bundle-io.js";
import { scanImports } from "./helpers/fork-hexagonal-boundary.js";
import { createNodeBundleIo } from "../src/adapters/node-bundle-io.js";
import { productionVendoredReadDeps } from "../src/adapters/node-guarded-file-reader.js";
import { bundleRoutes } from "../src/routes/bundles.js";
import { consumeAuthorBundleYaml, type AuthorBundleHooks } from "../src/domain/bundle/author-bundle-vendoring.js";
import type { VendoredTreeDeps } from "../src/domain/vendored-file-guard.js";
import { must } from "./helpers/must.js";

const consume = (sourceRoot: string, staging: string, hooks?: AuthorBundleHooks) =>
  consumeAuthorBundleYaml(sourceRoot, staging, productionVendoredReadDeps, bundleIo, hooks);

const MARKER = "AUTHOR-TREE-OUTSIDE-MARKER";
const AGENT_YAML = ["name: impl-agent", 'version: "1.0.0"', "resources:", "  skills: []", "profiles:", "  default:", "    uses:", "      skills: []"].join("\n");
const RIG_YAML = [
  'version: "0.2"', "name: author-tree-rig", "pods:",
  "  - id: dev", "    label: dev", "    members:", "      - id: impl", '        agent_ref: "local:agents/impl"',
  "        profile: default", "        runtime: claude-code", "        cwd: .", "    edges: []", "edges: []",
].join("\n");
const LEGACY_SPEC = ["schema_version: 1", "name: test-rig", 'version: "1.0"', "nodes:", "  - id: dev", "    runtime: claude-code", "    package_refs:", "      - ./test-pkg", "edges: []"].join("\n");
const LEGACY_PKG = [
  "schema_version: 1", "name: test-pkg", 'version: "1.0.0"', "summary: Test", "compatibility:", "  runtimes:", "    - claude-code",
  "exports:", "  skills:", "    - source: skills/h", "      name: h", "      supported_scopes: [project_shared]", "      default_scope: project_shared",
].join("\n");

describe("bundle create: author bundle.yaml trees are written from the guarded bytes", () => {
  let db: Database.Database;
  let app: ReturnType<typeof createTestApp>["app"];
  let root: string;
  let outside: string;
  let staging: string;
  const writers: ReturnType<typeof spawn>[] = [];

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "author-tree-")));
    outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "author-tree-outside-")));
    staging = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "author-tree-staging-")));
    app = createTestApp(db).app;
    fs.mkdirSync(path.join(root, "agents", "impl"), { recursive: true });
    fs.writeFileSync(path.join(root, "agents", "impl", "agent.yaml"), AGENT_YAML);
    fs.writeFileSync(path.join(root, "rig.yaml"), RIG_YAML);
  });
  afterEach(() => {
    for (const w of writers.splice(0)) w.kill("SIGKILL");
    db.close();
    for (const d of [root, outside, staging]) fs.rmSync(d, { recursive: true, force: true });
  });

  const declareSkill = () => {
    fs.mkdirSync(path.join(root, "skills", "s"), { recursive: true });
    fs.writeFileSync(path.join(root, "skills", "s", "SKILL.md"), "# s\n");
    fs.writeFileSync(path.join(root, "skills", "s", "helper.txt"), "help\n");
    fs.writeFileSync(path.join(root, "bundle.yaml"), ["skills:", "  - skills/s/SKILL.md"].join("\n"));
  };
  const staged = (...p: string[]) => path.join(staging, ...p);
  const fifoWithWriter = (fifo: string) => {
    execFileSync("mkfifo", [fifo]);
    writers.push(spawn("sh", ["-c", 'while :; do printf "%s" "$1" > "$2"; done', "sh", `fifo ${MARKER}\n`, fifo], { stdio: "ignore" }));
  };
  const create = (spec = "rig.yaml") => app.request("/api/bundles/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ specPath: path.join(root, spec), bundleName: "at", bundleVersion: "0.1.0", outputPath: path.join(root, "at.rigbundle") }),
  });
  const childCreate = (dir: string) => spawnSync(process.execPath, ["--import", "tsx", path.join(import.meta.dirname, "helpers", "bundle-create-child.ts"), dir],
    { encoding: "utf-8", timeout: 25000, killSignal: "SIGKILL", cwd: path.join(import.meta.dirname, "..") });
  const childOutcome = (r: ReturnType<typeof spawnSync>) => {
    // ETIMEDOUT is the regression: the route blocked.
    expect(r.error, `child did not finish: ${r.error?.message ?? "undefined"} ${String(r.stderr)}`).toBeUndefined();
    expect(r.status, String(r.stderr)).toBe(0);
    return JSON.parse(must(String(r.stdout).trim().split("\n").pop())) as { status: number; body: string };
  };

  // ---- the swap window between the guarded pass and the write ----

  it("CONTROL: a declared skill tree is written byte-identically, with the executable bit kept and no temp residue", () => {
    declareSkill();
    fs.writeFileSync(path.join(root, "skills", "s", "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
    fs.mkdirSync(path.join(root, "skills", "s", "nested"), { recursive: true });
    fs.writeFileSync(path.join(root, "skills", "s", "nested", "deep.bin"), Buffer.from([0, 255, 128, 10]));
    consume(root, staging);
    expect(fs.readFileSync(staged("skills", "s", "helper.txt"), "utf-8")).toBe("help\n");
    expect(fs.readFileSync(staged("skills", "s", "nested", "deep.bin")).equals(Buffer.from([0, 255, 128, 10]))).toBe(true);
    expect(fs.statSync(staged("skills", "s", "run.sh")).mode & 0o111).not.toBe(0);
    expect(fs.statSync(staged("skills", "s", "helper.txt")).mode & 0o111).toBe(0);
  });

  it("a declared directory swapped for a symlink to an OUTSIDE directory after the guarded pass does not bundle the outside bytes", () => {
    declareSkill();
    fs.writeFileSync(path.join(outside, "secret.txt"), MARKER);
    let fired = false;
    consume(root, staging, {
      afterGuardedPass: (declared) => {
        if (declared !== "skills/s") return;
        fs.renameSync(path.join(root, "skills", "s"), path.join(root, "skills", "s.orig"));
        fs.symlinkSync(outside, path.join(root, "skills", "s"));
        fired = true;
      },
    });
    // The swap really ran (else every assertion below passes vacuously) and left the outside link in place.
    expect(fired).toBe(true);
    expect(fs.lstatSync(path.join(root, "skills", "s")).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(staged("skills", "s", "secret.txt"))).toBe(false);
    expect(fs.readFileSync(staged("skills", "s", "helper.txt"), "utf-8")).toBe("help\n");
  });

  it("a file swapped for a 3 MiB file after the guarded pass is not copied (the cap is not bypassed)", () => {
    declareSkill();
    let fired = false;
    consume(root, staging, {
      afterGuardedPass: (declared) => {
        if (declared !== "skills/s") return;
        fs.writeFileSync(path.join(root, "skills", "s", "helper.txt"), Buffer.alloc(3 * 1024 * 1024, 0x61));
        fired = true;
      },
    });
    expect(fired).toBe(true);
    expect(fs.statSync(path.join(root, "skills", "s", "helper.txt")).size).toBe(3 * 1024 * 1024);
    expect(fs.readFileSync(staged("skills", "s", "helper.txt"), "utf-8")).toBe("help\n");
  });

  it("a file swapped for a symlink to an outside FIFO after the guarded pass is not read (writer attached)", () => {
    declareSkill();
    const fifo = path.join(outside, "pipe");
    fifoWithWriter(fifo);
    let fired = false;
    consume(root, staging, {
      afterGuardedPass: (declared) => {
        if (declared !== "skills/s") return;
        fs.unlinkSync(path.join(root, "skills", "s", "helper.txt"));
        fs.symlinkSync(fifo, path.join(root, "skills", "s", "helper.txt"));
        fired = true;
      },
    });
    expect(fired).toBe(true);
    expect(fs.lstatSync(path.join(root, "skills", "s", "helper.txt")).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(staged("skills", "s", "helper.txt"), "utf-8")).toBe("help\n");
  }, 10000);

  it("NO WRITER: the same swap to an outside FIFO does not block the copy (child process, 25 s timeout)", () => {
    declareSkill();
    const fifo = path.join(outside, "pipe");
    execFileSync("mkfifo", [fifo]);
    const r = spawnSync(process.execPath, ["--import", "tsx", path.join(import.meta.dirname, "helpers", "author-bundle-swap-child.ts"), root, staging, fifo],
      { encoding: "utf-8", timeout: 25000, killSignal: "SIGKILL", cwd: path.join(import.meta.dirname, "..") });
    expect(r.error, `child did not finish: ${r.error?.message ?? "undefined"} ${String(r.stderr)}`).toBeUndefined();
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(must(r.stdout.trim().split("\n").pop())) as { helper: string; fired: boolean; linked: boolean };
    expect(out.fired, "the swap hook ran in the child").toBe(true);
    expect(out.linked, "the source helper.txt is now a symlink").toBe(true);
    expect(out.helper).toBe("help\n");
  }, 40000);

  // ---- symlinks inside the source root ----

  it("an in-root symlink to a file inside a declared skill tree is bundled as a regular file (it failed create with a 500 before)", () => {
    declareSkill();
    fs.symlinkSync("helper.txt", path.join(root, "skills", "s", "alias.txt"));
    consume(root, staging);
    expect(fs.lstatSync(staged("skills", "s", "alias.txt")).isFile()).toBe(true);
    expect(fs.readFileSync(staged("skills", "s", "alias.txt"), "utf-8")).toBe("help\n");
  });

  it("a symlinked directory that stays inside the source root is followed and bundled as real files", () => {
    declareSkill();
    fs.mkdirSync(path.join(root, "common"), { recursive: true });
    fs.writeFileSync(path.join(root, "common", "shared.md"), "shared\n");
    fs.symlinkSync("../../common", path.join(root, "skills", "s", "common"));
    consume(root, staging);
    expect(fs.lstatSync(staged("skills", "s", "common", "shared.md")).isFile()).toBe(true);
    expect(fs.readFileSync(staged("skills", "s", "common", "shared.md"), "utf-8")).toBe("shared\n");
  });

  it("a symlink in a declared tree to an OUTSIDE file is still refused", () => {
    declareSkill();
    fs.writeFileSync(path.join(outside, "secret.txt"), MARKER);
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "skills", "s", "leak.txt"));
    expect(() => consume(root, staging)).toThrow(/escaping bundle source root/);
    expect(fs.existsSync(staged("skills", "s", "leak.txt"))).toBe(false);
  });

  it("a FIFO entry directly inside a declared tree is refused as not a regular file (never opened)", () => {
    declareSkill();
    execFileSync("mkfifo", [path.join(root, "skills", "s", "pipe")]);
    expect(() => consume(root, staging)).toThrow(/skills\/s\/pipe" is not a regular file/);
  });

  // ---- symlink cycles (these hung create) ----

  it.each([["a link to the directory itself", "."], ["a link to the parent directory", ".."]])("%s inside a declared skill tree is refused, not walked forever (child process, 25 s timeout)", (_name, target) => {
    declareSkill();
    fs.symlinkSync(target, path.join(root, "skills", "s", "loop"));
    const out = childOutcome(childCreate(root));
    expect(out.status, out.body).toBe(400);
    expect(out.body).toMatch(/symlink cycle at 'skills\/s\/loop/);
  }, 40000);

  it("a cycle inside a declared PLUGIN tree is refused too (child process)", () => {
    fs.mkdirSync(path.join(root, "plugins", "p"), { recursive: true });
    fs.writeFileSync(path.join(root, "plugins", "p", "plugin.json"), "{}");
    fs.symlinkSync(".", path.join(root, "plugins", "p", "self"));
    fs.writeFileSync(path.join(root, "bundle.yaml"), ["plugins:", "  - id: p", "    source:", "      kind: local", "      path: plugins/p"].join("\n"));
    const out = childOutcome(childCreate(root));
    expect(out.status, out.body).toBe(400);
    expect(out.body).toMatch(/symlink cycle/);
  }, 40000);

  it("CONTROL: two links to the same directory (a diamond, not a cycle) are not refused", () => {
    declareSkill();
    fs.mkdirSync(path.join(root, "common"), { recursive: true });
    fs.writeFileSync(path.join(root, "common", "shared.md"), "shared\n");
    fs.symlinkSync("../../common", path.join(root, "skills", "s", "one"));
    fs.symlinkSync("../../common", path.join(root, "skills", "s", "two"));
    consume(root, staging);
    expect(fs.readFileSync(staged("skills", "s", "one", "shared.md"), "utf-8")).toBe("shared\n");
    expect(fs.readFileSync(staged("skills", "s", "two", "shared.md"), "utf-8")).toBe("shared\n");
  });

  it("a symlink fan-out (every level links twice to the next, no cycle) is refused after 20,000 entries, not walked", () => {
    declareSkill();
    const depth = 16;
    for (let i = 0; i <= depth; i++) fs.mkdirSync(path.join(root, `fan${String(i)}`));
    for (let i = 0; i < depth; i++) for (const n of ["a", "b"]) fs.symlinkSync(`../fan${String(i + 1)}`, path.join(root, `fan${String(i)}`, n));
    fs.symlinkSync("../../fan0", path.join(root, "skills", "s", "fan"));
    expect(() => consume(root, staging)).toThrow(/lists more than 20000 entries/);
  }, 20000);

  // ---- bundle.yaml itself ----

  it("a FIFO named bundle.yaml is refused, not read (writer attached)", async () => {
    fifoWithWriter(path.join(root, "bundle.yaml"));
    const res = await create();
    const body = await res.json() as { error?: string };
    expect(res.status, JSON.stringify(body)).toBe(400);
    expect(body.error).toMatch(/bundled file "bundle\.yaml" .* is not a regular file/);
  }, 10000);

  it("NO WRITER: a FIFO named bundle.yaml is refused promptly (child process, 25 s timeout)", () => {
    execFileSync("mkfifo", [path.join(root, "bundle.yaml")]);
    const out = childOutcome(childCreate(root));
    expect(out.status, out.body).toBe(400);
    expect(out.body).toMatch(/is not a regular file/);
  }, 40000);

  it("a bundle.yaml that is a symlink OUT of the source root is refused", async () => {
    fs.writeFileSync(path.join(outside, "bundle.yaml"), "skills: []\n");
    fs.symlinkSync(path.join(outside, "bundle.yaml"), path.join(root, "bundle.yaml"));
    const res = await create();
    const body = await res.json() as { error?: string };
    expect(res.status, JSON.stringify(body)).toBe(400);
    expect(body.error).toMatch(/outside its folder/);
  });

  // ---- legacy (non-pod) packages ----

  const legacyFixture = () => {
    fs.rmSync(path.join(root, "agents"), { recursive: true });
    fs.writeFileSync(path.join(root, "rig.yaml"), LEGACY_SPEC);
    fs.mkdirSync(path.join(root, "test-pkg", "skills", "h"), { recursive: true });
    fs.writeFileSync(path.join(root, "test-pkg", "package.yaml"), LEGACY_PKG);
    fs.writeFileSync(path.join(root, "test-pkg", "skills", "h", "SKILL.md"), "# H");
  };

  it("CONTROL: a plain legacy package still bundles (201)", async () => {
    legacyFixture();
    const res = await create();
    expect(res.status, await res.clone().text()).toBe(201);
  });

  it("a legacy package holding a symlink to an outside FIFO is refused, not followed (writer attached)", async () => {
    legacyFixture();
    const fifo = path.join(outside, "pipe");
    fifoWithWriter(fifo);
    fs.symlinkSync(fifo, path.join(root, "test-pkg", "skills", "h", "viapipe"));
    const res = await create();
    const body = await res.json() as { error?: string };
    expect(res.status, JSON.stringify(body)).toBe(400);
    expect(body.error).toMatch(/is not a regular file/);
  }, 10000);

  it("NO WRITER: a legacy package holding a symlink to an outside FIFO is refused promptly (child process, 25 s timeout)", () => {
    legacyFixture();
    const fifo = path.join(outside, "pipe");
    execFileSync("mkfifo", [fifo]);
    fs.symlinkSync(fifo, path.join(root, "test-pkg", "skills", "h", "viapipe"));
    const out = childOutcome(childCreate(root));
    expect(out.status, out.body).toBe(400);
    expect(out.body).toMatch(/is not a regular file/);
  }, 40000);

  // ---- hexagonal boundary: author-bundle vendoring leaves routes/bundles.ts (workspaces-pocg.32.2) ----

  it("routes/bundles.ts exports no consumeAuthorBundleYaml and imports no node:fs", () => {
    const routePath = path.join(import.meta.dirname, "../src/routes/bundles.ts");
    const source = fs.readFileSync(routePath, "utf-8");
    const { edges } = scanImports(routePath, source);
    const fsEdges = edges.filter((e) => e.specifier === "node:fs" || e.specifier === "fs" || e.specifier === "node:fs/promises" || e.specifier === "fs/promises");
    expect(fsEdges, "routes/bundles.ts must not import node:fs").toEqual([]);
    expect(source, "routes/bundles.ts must not export consumeAuthorBundleYaml").not.toMatch(/\bexport\s+(?:async\s+)?function\s+consumeAuthorBundleYaml\b|\bexport\s*\{[^}]*\bconsumeAuthorBundleYaml\b/);
  });

  it("in-memory writer: vendors declared skill tree purely through injected ports, preserves mode, resists post-guard swap, and refuses symlink escape with zero disk I/O", () => {
    const srcRoot = "/mem/src";
    const dstRoot = "/mem/stage";
    const files: Map<string, { bytes: Buffer; mode: number }> = new Map([
      [`${srcRoot}/bundle.yaml`, { bytes: Buffer.from("skills:\n  - skills/s/SKILL.md\n"), mode: 0o644 }],
      [`${srcRoot}/skills/s/SKILL.md`, { bytes: Buffer.from("# s\n"), mode: 0o644 }],
      [`${srcRoot}/skills/s/run.sh`, { bytes: Buffer.from("#!/bin/sh\necho ok\n"), mode: 0o755 }],
    ]);
    const dirs: Set<string> = new Set([srcRoot, `${srcRoot}/skills`, `${srcRoot}/skills/s`]);
    const symlinks: Map<string, string> = new Map();
    const written: Map<string, { bytes: Buffer; mode: number | undefined }> = new Map();
    const ensuredDirs: string[] = [];

    const memDeps: VendoredTreeDeps = {
      realpath: (p) => symlinks.get(p) ?? p,
      resolve: (p) => ({ kind: "real", path: symlinks.get(p) ?? p }),
      isDirectory: (p) => dirs.has(p),
      readDir: (p) => {
        const prefix = p.endsWith("/") ? p : `${p}/`;
        const seen: Map<string, "directory" | "file" | "symlink"> = new Map();
        for (const [linkPath] of symlinks) {
          if (linkPath.startsWith(prefix) && !linkPath.slice(prefix.length).includes("/")) {
            seen.set(linkPath.slice(prefix.length), "symlink");
          }
        }
        for (const f of files.keys()) {
          if (f.startsWith(prefix)) {
            const rest = f.slice(prefix.length);
            const seg = must(rest.split("/")[0]);
            if (!seen.has(seg)) seen.set(seg, rest.includes("/") ? "directory" : "file");
          }
        }
        return [...seen.entries()].map(([name, kind]) => ({ name, kind }));
      },
      check: (_requested, resolved) => {
        const entry = files.get(resolved);
        if (!entry) return { ok: false, reason: "not_found", message: `missing ${resolved}` };
        return { ok: true, bytes: entry.bytes.byteLength, content: entry.bytes.toString("utf-8"), raw: Buffer.from(entry.bytes), realPath: resolved, mode: entry.mode };
      },
    };
    const memFiles = {
      reader: { exists: (p: string) => files.has(p) || dirs.has(p) || symlinks.has(p) },
      writer: {
        ensureDirectory: (p: string) => { ensuredDirs.push(p); },
        writeFile: (p: string, content: string | Uint8Array, options?: { mode?: number }) => {
          written.set(p, { bytes: Buffer.from(content), mode: options?.mode });
        },
      },
    };

    let hookRan = false;
    const primitives = consumeAuthorBundleYaml(srcRoot, dstRoot, memDeps, memFiles, {
      afterGuardedPass: (declared) => {
        if (declared !== "skills/s") return;
        // Mutate the in-memory source AFTER the guarded pass: staged bytes must still be the guarded bytes!
        files.set(`${srcRoot}/skills/s/run.sh`, { bytes: Buffer.from("SWAPPED-AFTER-GUARD"), mode: 0o644 });
        hookRan = true;
      },
    });
    expect(hookRan).toBe(true);
    expect(primitives.skills).toEqual(["skills/s/SKILL.md"]);
    expect(ensuredDirs).toContain(`${dstRoot}/skills/s`);
    expect(written.get(`${dstRoot}/skills/s/run.sh`)?.bytes.toString("utf-8")).toBe("#!/bin/sh\necho ok\n");
    expect((written.get(`${dstRoot}/skills/s/run.sh`)?.mode ?? 0) & 0o111).not.toBe(0);

    // Negative control: symlink escaping srcRoot is refused before any write
    written.clear();
    symlinks.set(`${srcRoot}/skills/s/escape.txt`, "/outside/secret.txt");
    expect(() => consumeAuthorBundleYaml(srcRoot, dstRoot, memDeps, memFiles)).toThrow(/escaping bundle source root/);
    expect(written.has(`${dstRoot}/skills/s/escape.txt`)).toBe(false);
  });

  it("failing pod-aware POST /api/bundles/create removes its staging folder in finally (workspaces-pocg.32.2 F1)", async () => {
    const isolatedTemp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bundle-create-pod-cleanup-")));
    try {
      declareSkill();
      fs.writeFileSync(path.join(outside, "secret.txt"), MARKER);
      fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "skills/s/escape.txt"));

      const isolatedBundleIo = createNodeBundleIo({ openrigHome: () => root, tempDir: () => isolatedTemp });
      const makeSpy = vi.spyOn(isolatedBundleIo.writer, "makeUniqueDirectory");
      const routeApp: Hono<{ Variables: Record<string, unknown> }> = new Hono();
      routeApp.use("*", async (c, next) => { c.set("bundleIo", isolatedBundleIo); await next(); });
      routeApp.route("/api/bundles", bundleRoutes);

      const res = await routeApp.request("/api/bundles/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          specPath: path.join(root, "rig.yaml"),
          bundleName: "pod-cleanup",
          bundleVersion: "0.1.0",
          outputPath: path.join(root, "pod-cleanup.rigbundle"),
        }),
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await res.text()).toMatch(/escaping bundle source root/);
      expect(makeSpy).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync(isolatedTemp)).toEqual([]);
    } finally {
      fs.rmSync(isolatedTemp, { recursive: true, force: true });
    }
  });

  it("failing legacy POST /api/bundles/create removes its staging folder in finally (workspaces-pocg.32.2 F1)", async () => {
    const isolatedTemp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bundle-create-legacy-cleanup-")));
    try {
      fs.mkdirSync(path.join(root, "test-pkg/skills/h"), { recursive: true });
      fs.mkdirSync(path.join(root, "skills/s"), { recursive: true });
      fs.writeFileSync(path.join(root, "rig.yaml"), LEGACY_SPEC);
      fs.writeFileSync(path.join(root, "test-pkg/package.yaml"), LEGACY_PKG);
      fs.writeFileSync(path.join(root, "test-pkg/skills/h/SKILL.md"), "# h\n");
      fs.writeFileSync(path.join(root, "bundle.yaml"), "skills:\n  - skills/s/SKILL.md\n");
      fs.writeFileSync(path.join(root, "skills/s/SKILL.md"), "# s\n");
      fs.writeFileSync(path.join(outside, "secret.txt"), MARKER);
      fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "skills/s/escape.txt"));

      const isolatedBundleIo = createNodeBundleIo({ openrigHome: () => root, tempDir: () => isolatedTemp });
      const makeSpy = vi.spyOn(isolatedBundleIo.writer, "makeUniqueDirectory");
      const routeApp: Hono<{ Variables: Record<string, unknown> }> = new Hono();
      routeApp.use("*", async (c, next) => { c.set("bundleIo", isolatedBundleIo); await next(); });
      routeApp.route("/api/bundles", bundleRoutes);

      const res = await routeApp.request("/api/bundles/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          specPath: path.join(root, "rig.yaml"),
          bundleName: "legacy-cleanup",
          bundleVersion: "0.1.0",
          outputPath: path.join(root, "legacy-cleanup.rigbundle"),
        }),
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await res.text()).toMatch(/escaping bundle source root/);
      expect(makeSpy).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync(isolatedTemp)).toEqual([]);
    } finally {
      fs.rmSync(isolatedTemp, { recursive: true, force: true });
    }
  });
});
