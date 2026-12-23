import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { NodeCodeModeExecutor } from "../src/adapters/code-mode-executor.js";

// Private fixture: no live rig, credentials, or user worktree is read.
describe("Code Mode owned worktree access", () => {
  let tmp: string;
  let seat: string;
  let owned: string;
  let other: string;
  let roots: string[];
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "code-owned-")));
    seat = path.join(tmp, "seat"); owned = path.join(tmp, "owned"); other = path.join(tmp, "other");
    for (const dir of [seat, owned, other]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(seat, "seat.txt"), "seat");
    fs.writeFileSync(path.join(owned, "owned.txt"), "owned");
    fs.writeFileSync(path.join(other, "other.txt"), "other");
    fs.writeFileSync(path.join(owned, ".env"), "not-readable");
    fs.symlinkSync(other, path.join(owned, "escape"));
    roots = [owned];
  });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it("reads only an owned worktree and resolves ownership again for each call", async () => {
    const executor = new NodeCodeModeExecutor({ ownedWorktreeRoots: () => Promise.resolve(roots) });
    const read = (file: string) => executor.execute({ workspaceRoot: seat, code: `return await ws.readText(${JSON.stringify(file)});` });
    expect(await read("seat.txt")).toMatchObject({ ok: true, value: "seat" });
    expect(await read("  seat.txt  ")).toMatchObject({ ok: true, value: "seat" });
    expect(await read(path.join(owned, "owned.txt"))).toMatchObject({ ok: true, value: "owned" });
    expect(await read("../owned/owned.txt")).toMatchObject({ ok: true, value: "owned" });
    const listed = await executor.execute({ workspaceRoot: seat, code: `const xs = await ws.listFiles(${JSON.stringify(owned)}); return { files: xs, value: await ws.readText(xs[0]) };` });
    expect(listed).toMatchObject({ ok: true, value: { files: ["../owned/owned.txt"], value: "owned" } });
    const searched = await executor.execute({ workspaceRoot: seat, code: `return await ws.grep("owned", ${JSON.stringify(owned)});` });
    expect(searched).toMatchObject({ ok: true, value: [{ file: "../owned/owned.txt", line: 1, text: "owned" }] });
    expect(await read(path.join(other, "other.txt"))).toMatchObject({ ok: false });
    expect(await read(path.join(tmp, "other", "..", "other", "other.txt"))).toMatchObject({ ok: false });
    expect(await read(path.join(tmp, "repo.txt"))).toMatchObject({ ok: false });
    expect(await read(path.join(owned, "escape", "other.txt"))).toMatchObject({ ok: false });
    expect(await read(path.join(owned, ".env"))).toMatchObject({ ok: false });
    expect(await read(`  ${path.join(owned, ".env")}  `)).toMatchObject({ ok: false });
    roots = [];
    expect(await read(path.join(owned, "owned.txt"))).toMatchObject({ ok: false });
  });
  it("keeps prefix-sharing owned worktrees distinct (workspaces-39r49 L892)", async () => {
    const ownedSibling = path.join(tmp, "owned-2");
    const unauthorizedSibling = path.join(tmp, "owned-evil");
    fs.mkdirSync(ownedSibling);
    fs.mkdirSync(unauthorizedSibling);
    fs.writeFileSync(path.join(ownedSibling, "sibling.txt"), "owned-2-data");
    fs.writeFileSync(path.join(unauthorizedSibling, "secret.txt"), "secret");
    // Sorted lexicographically like ownedCodeModeWorktrees(): "owned" precedes "owned-2".
    roots = [owned, ownedSibling].sort();
    const executor = new NodeCodeModeExecutor({ ownedWorktreeRoots: () => Promise.resolve(roots) });
    const read = (file: string) => executor.execute({ workspaceRoot: seat, code: `return await ws.readText(${JSON.stringify(file)});` });
    expect(await read(path.join(ownedSibling, "sibling.txt"))).toMatchObject({ ok: true, value: "owned-2-data" });
    expect(await read(path.join(unauthorizedSibling, "secret.txt"))).toMatchObject({ ok: false });
  });
  it("preserves relative reads when an ancestor directory has a secret-like name", async () => {
    const workspace = path.join(tmp, "project-secret"); fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(workspace, "public.txt"), "public");
    const result = await new NodeCodeModeExecutor().execute({ workspaceRoot: workspace, code: 'return await ws.readText("public.txt");' });
    expect(result).toMatchObject({ ok: true, value: "public" });
  });
  it("retains only the seat root if owner inventory fails", async () => {
    const executor = new NodeCodeModeExecutor({ ownedWorktreeRoots: () => { throw new Error("unavailable"); } });
    const inside = await executor.execute({ workspaceRoot: seat, code: 'return await ws.readText("seat.txt");' });
    const outside = await executor.execute({ workspaceRoot: seat, code: `return await ws.readText(${JSON.stringify(path.join(owned, "owned.txt"))});` });
    expect(inside).toMatchObject({ ok: true, value: "seat" });
    expect(outside).toMatchObject({ ok: false });
  });
  it("keeps the execution timeout when owner inventory stalls", async () => {
    const executor = new NodeCodeModeExecutor({ ownedWorktreeRoots: () => new Promise<readonly string[]>(() => undefined) });
    const result = await executor.execute({ workspaceRoot: seat, code: "return 1;", timeoutMs: 1000 });
    expect(result).toMatchObject({ ok: false, code: "timeout" });
  });

});

describe("Code Mode ownership inventory", () => {
  it("uses registered, valid owner markers and updates on the next call", async () => {
    const { hermeticGitEnv } = await import("./helpers/hermetic-git-env.js");
    const { ownedCodeModeWorktrees } = await import("../src/adapters/code-mode-owned-worktrees.js");
    const { nodeWorktreeInventory } = await import("../src/adapters/node-worktree-inventory.js");
    const { seatOwnsTree } = await import("../src/domain/worktree/ports.js");
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "code-owner-inv-")));
    for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) vi.stubEnv(key, undefined);
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_SYSTEM", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    const repo = path.join(root, "repo"); fs.mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", env: { ...hermeticGitEnv(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    try {
      git(repo, "init", "-q", "-b", "main");
      fs.writeFileSync(path.join(repo, "f"), "file"); git(repo, "add", "f"); git(repo, "commit", "-q", "-m", "one");
      const seat = path.join(repo, ".workspaces", "seat"); fs.mkdirSync(seat, { recursive: true });
      const owned = path.join(repo, ".rig-worktrees", "owned");
      const other = path.join(repo, ".rig-worktrees", "other");
      const unmarked = path.join(repo, ".rig-worktrees", "unmarked");
      const external = path.join(root, "external");
      const malformed = path.join(repo, ".rig-worktrees", "malformed");
      const stale = path.join(repo, ".rig-worktrees", "stale");
      for (const tree of [owned, other, unmarked, external, malformed, stale]) git(repo, "worktree", "add", "-q", "--detach", tree);
      const marker = (tree: string) => path.join(git(tree, "rev-parse", "--path-format=absolute", "--git-dir").trim(), "openrig-owner");
      fs.writeFileSync(marker(owned), "session=build-impl2@openrig\n");
      fs.writeFileSync(marker(other), "session=build-impl3@openrig\n");
      fs.writeFileSync(marker(external), "session=build-impl2@openrig\n");
      fs.writeFileSync(marker(malformed), "session=build-impl2@openrig\nsession=build-impl2@openrig\n");
      fs.writeFileSync(marker(stale), "session=build-impl2@openrig\n");
      fs.renameSync(stale, path.join(root, "moved-stale"));
      const inventory = nodeWorktreeInventory();
      const repoFacts = await inventory.repoOf(seat);
      expect(repoFacts).not.toBeNull();
      if (!repoFacts) throw new Error("fixture repository missing");
      const listing = await inventory.list(repoFacts, { includeStatus: () => false });
      const judged = listing.trees.filter((tree) => {
        if (tree.prunable || tree.factError || !tree.path.startsWith(path.join(repo, ".rig-worktrees") + path.sep)) return false;
        const result = seatOwnsTree({ ok: true, value: tree.ownerMarker }, "build-impl2@openrig");
        return "owned" in result && result.owned;
      }).map((tree) => tree.path).sort();
      expect(judged).toEqual([owned]);
      expect(await ownedCodeModeWorktrees(seat, "build-impl2@openrig")).toEqual(judged);
      const server = fileURLToPath(new URL("../dist/adapters/code-mode-mcp-server.js", import.meta.url));
      const call = (seatArgs: string[], file: string) => {
        const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "openrig_code_exec", arguments: { code: `return await ws.readText(${JSON.stringify(file)});` } } };
        const proc = spawnSync(process.execPath, [server, "--workspace", seat, ...seatArgs], {
          input: `${JSON.stringify(request)}\n`, encoding: "utf8", timeout: 15_000,
          env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: root, OPENRIG_HOME: path.join(root, "private-openrig"), OPENRIG_SESSION_NAME: "build-impl2@openrig" },
        });
        expect(proc.status).toBe(0);
        return JSON.parse(proc.stdout) as { result: { isError: boolean; content: { text: string }[] } };
      };
      expect(call(["--seat", "build-impl2@openrig"], path.join(owned, "f")).result.isError).toBe(false);
      // workspaces-wm5tu: a seat in <repository>/.workspaces reads its repository and every tree in .rig-worktrees, whoever owns it
      // and with or without a projected identity. A tree of the same repository that lies elsewhere stays out, owner marker or not.
      for (const seatArgs of [["--seat", "build-impl2@openrig"], ["--seat", ""], []]) {
        expect(call(seatArgs, path.join(other, "f")).result.isError).toBe(false);
        expect(call(seatArgs, path.join(repo, "f")).result.isError).toBe(false);
        expect(call(seatArgs, path.join(external, "f")).result.isError).toBe(true);
      }
      expect(await ownedCodeModeWorktrees(seat, undefined)).toEqual([]);
      expect(await ownedCodeModeWorktrees(seat, "")).toEqual([]);
      fs.writeFileSync(marker(owned), "session=build-impl3@openrig\n");
      fs.writeFileSync(marker(unmarked), "session=build-impl2@openrig\n");
      expect(await ownedCodeModeWorktrees(seat, "build-impl2@openrig")).toEqual([unmarked]);
    } finally { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("resolves ownership when the main checkout uses a separate metadata directory", async () => {
    const { hermeticGitEnv } = await import("./helpers/hermetic-git-env.js");
    const { ownedCodeModeWorktrees } = await import("../src/adapters/code-mode-owned-worktrees.js");
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "code-owner-separate-")));
    const repo = path.join(root, "repo"); fs.mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", env: { ...hermeticGitEnv(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    try {
      git(repo, "init", "-q", "-b", "main", "--separate-git-dir", path.join(root, "metadata"));
      fs.writeFileSync(path.join(repo, "f"), "file"); git(repo, "add", "f"); git(repo, "commit", "-q", "-m", "one");
      const seat = path.join(repo, ".workspaces", "seat"); fs.mkdirSync(seat, { recursive: true });
      const owned = path.join(repo, ".rig-worktrees", "owned"); git(repo, "worktree", "add", "-q", "--detach", owned);
      const admin = git(owned, "rev-parse", "--path-format=absolute", "--git-dir").trim();
      fs.writeFileSync(path.join(admin, "openrig-owner"), "session=build-impl2@openrig\n");
      expect(await ownedCodeModeWorktrees(seat, "build-impl2@openrig")).toEqual([owned]);
      expect(await ownedCodeModeWorktrees(owned, "build-impl2@openrig")).toEqual([owned]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

});

describe("Code Mode tool instructions", () => {
  it("publishes a signature and executable example for every workspace helper", async () => {
    const { OPENRIG_CODE_EXEC_TOOL_SPEC } = await import("../src/adapters/code-mode-mcp-server.js");
    const description = OPENRIG_CODE_EXEC_TOOL_SPEC.description;
    for (const fragment of [
      "ws.readText(path: string)", 'ws.readText("README.md")',
      "ws.listFiles(dir?: string)", 'ws.listFiles(".")',
      "ws.grep(pattern: string, dir?: string)", 'ws.grep("needle", ".")',
      "ws.gitRead(args: string[])", 'ws.gitRead(["status", "--porcelain"])',
      "ws.rigRead(args: string[])", 'ws.rigRead(["ps"])',
    ]) expect(description).toContain(fragment);
    const guidance = fs.readFileSync(new URL("../assets/guidance/openrig-start.md", import.meta.url), "utf8");
    // workspaces-vf4pb.4: a Codex seat's Code Mode is Codex's own exec tool; openrig_code_exec is the Agy and Pi tool.
    expect(guidance).toContain("On Codex that is Codex's own `exec` tool");
    expect(guidance).toContain("When an Agy or Pi seat exposes `openrig_code_exec`");
    expect(guidance).not.toContain("Codex seat exposes `openrig_code_exec`");
  });
});

describe("Code Mode MCP server seat identity", () => {
  it("parses the trusted seat name at the server", async () => {
    const { parseCodeModeMcpServerArgs } = await import("../src/adapters/code-mode-mcp-server.js");
    expect(parseCodeModeMcpServerArgs(["--workspace", "/seat", "--seat", "build-impl2@openrig"])).toEqual({ workspaceRoot: "/seat", sessionName: "build-impl2@openrig" });
    expect(parseCodeModeMcpServerArgs(["--workspace", "/seat"])).toEqual({ workspaceRoot: "/seat" });
    expect(parseCodeModeMcpServerArgs(["--workspace", "/seat", "--seat", ""])).toEqual({ workspaceRoot: "/seat" });
  });
});
