// workspaces-yqlx2: `status` answers in a repository that tracks a file over the 8 MiB object budget, at the root and through -C on a
// linked worktree. A file whose recorded stat is stale is hashed in pieces, as git hashes it, so its size is no reason to refuse;
// only a diff that must hold the content keeps the cap. The git CLI is the oracle.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NodeCodeModeExecutor } from "../src/adapters/code-mode-executor.js";
import { OPENRIG_CODE_EXEC_TOOL_SPEC } from "../src/adapters/code-mode-mcp-server.js";
import { GIT_READ_LIMITS, runConfinedGitRead, runConfinedWorktreeGitRead, type ConfinedGitReadOptions } from "../src/adapters/confined-repository-files.js";
import { ConfinedWorkTreeFiles } from "../src/adapters/confined-work-tree-files.js";
import { nodeZlibInflater } from "../src/adapters/node-zlib-inflater.js";
import { GitReadError } from "../src/domain/code-mode-exec/git-read/git-objects.js";
import { Repository } from "../src/domain/code-mode-exec/git-read/repository.js";
import { runGitRead } from "../src/domain/code-mode-exec/git-read/verbs.js";
import { dirRepositoryFiles, makeFixtureRepo, testBudget, type FixtureRepo } from "./helpers/git-read-fixture.js";

const CAN_READ_GIT = process.platform === "linux" || process.platform === "darwin";
/** The reported file: qa-assets/IMG_0901.jpeg, 8399777 bytes, over the 8388608-byte object budget. */
const BIG = "qa-assets/IMG_0901.jpeg";
const BIG_BYTES = 8_399_777;
const COMMITTED = new Date("2024-01-02T03:04:05Z");
const TOUCHED = new Date("2024-06-07T08:09:10Z");

let repo: FixtureRepo;
let root: string;
let tree: string;
let seat: string;

function picture(last: number): Buffer {
  const bytes = Buffer.alloc(BIG_BYTES, 7);
  bytes[0] = 0;
  bytes[BIG_BYTES - 1] = last;
  return bytes;
}

/** Give the big file these bytes and time in one work tree. */
function put(dir: string, last: number, when: Date): void {
  fs.writeFileSync(path.join(dir, BIG), picture(last));
  fs.utimesSync(path.join(dir, BIG), when, when);
}

function outcome(run: () => { readonly stdout: string }): string {
  try {
    return run().stdout;
  } catch (error) {
    if (error instanceof GitReadError) return `${error.code}: ${error.message}`;
    throw error;
  }
}

const atRoot = (argv: readonly string[], opts: ConfinedGitReadOptions = {}): string => outcome(() => runConfinedGitRead(root, argv, opts));
const atTree = (argv: readonly string[], opts: ConfinedGitReadOptions = {}): string => outcome(() => runConfinedWorktreeGitRead(root, tree, argv, opts));
const git = (dir: string, argv: readonly string[]): string => repo.git(["--no-optional-locks", "-C", dir, ...argv]);

describe.runIf(CAN_READ_GIT)("workspaces-yqlx2: status with a tracked file over the object budget", () => {
  beforeAll(() => {
    repo = makeFixtureRepo();
    root = fs.realpathSync.native(repo.root);
    repo.write(".gitignore", "/.workspaces/\n/.rig-worktrees/\n");
    repo.write("notes.txt", "one\n");
    repo.write(BIG, picture(1));
    fs.utimesSync(path.join(root, BIG), COMMITTED, COMMITTED);
    repo.commit("first", 1_700_000_000);
    tree = path.join(root, ".rig-worktrees", "unit");
    repo.git(["worktree", "add", "-q", "-b", "feature", tree]);
    seat = path.join(root, ".workspaces", "build-impl2");
    fs.mkdirSync(seat, { recursive: true });
  });
  afterAll(() => { repo.cleanup(); });
  beforeEach(() => {
    for (const dir of [root, tree]) {
      put(dir, 1, COMMITTED);
      fs.writeFileSync(path.join(dir, "notes.txt"), "one\n");
      // Dropping the recorded stats first makes the refresh record this file's own, to the nanosecond.
      repo.git(["-C", dir, "read-tree", "HEAD"]);
      repo.git(["-C", dir, "update-index", "-q", "--refresh"]);
    }
  });

  it("control: the file is over the budget, and with a fresh stat cache it is never read", () => {
    expect(BIG_BYTES).toBeGreaterThan(GIT_READ_LIMITS.maxObjectBytes);
    expect(atRoot(["status", "--porcelain"])).toBe("");
    expect(atTree(["status", "--porcelain"])).toBe("");
  });

  it.each([["--porcelain"], ["-s"]])("status %s reads an unchanged file whose stat is stale, at the root and in a linked worktree", (form) => {
    put(root, 1, TOUCHED);
    put(tree, 1, TOUCHED);
    expect(git(root, ["status", form])).toBe("");
    expect(atRoot(["status", form])).toBe("");
    expect(atTree(["status", form])).toBe("");
  });

  it("a stat that differs only below the second, which the CLI never refreshes, does not leave status refused for good", () => {
    const indexFile = path.join(root, ".git", "index");
    const index = fs.readFileSync(indexFile);
    // A version 2 entry is 62 bytes of fixed fields before its path; the change time's nanoseconds are the second of them.
    const at = index.indexOf(BIG) - 62 + 4;
    const nsec = Number(fs.lstatSync(path.join(root, BIG), { bigint: true }).ctimeNs % 1_000_000_000n);
    expect(index.readUInt32BE(at)).toBe(nsec);
    const other = (nsec + 1) % 1_000_000_000;
    index.writeUInt32BE(other, at);
    const body = index.subarray(0, index.length - 20);
    fs.writeFileSync(indexFile, Buffer.concat([body, createHash("sha1").update(body).digest()]));
    expect(repo.git(["-C", root, "status", "--porcelain"])).toBe("");
    expect(fs.readFileSync(indexFile).readUInt32BE(at)).toBe(other);
    expect(atRoot(["status", "--porcelain"])).toBe("");
  });

  it("status reports a change of one byte at the end of the file, at the root and in a linked worktree", () => {
    put(root, 2, TOUCHED);
    put(tree, 2, TOUCHED);
    const expected = git(root, ["status", "--porcelain"]);
    expect(expected).toBe(` M ${BIG}\n`);
    expect(atRoot(["status", "--porcelain"])).toBe(expected);
    expect(atTree(["status", "--porcelain"])).toBe(expected);
  });

  it("answers a Code Mode seat of that repository through ws.gitRead, with and without -C", async () => {
    put(root, 1, TOUCHED);
    put(tree, 2, TOUCHED);
    const code = `return [await ws.gitRead(["status", "--porcelain"]), await ws.gitRead(["-C", ${JSON.stringify(tree)}, "status", "--porcelain"])];`;
    expect(await new NodeCodeModeExecutor().execute({ code, workspaceRoot: seat })).toMatchObject({
      ok: true,
      value: [{ exitCode: 0, stdout: "", truncated: false }, { exitCode: 0, stdout: ` M ${BIG}\n`, truncated: false }],
    });
  });

  it("work-tree bytes hashed for status do not count against the call's repository-data budget", () => {
    put(root, 1, TOUCHED);
    expect(atRoot(["status", "--porcelain"], { limits: { maxBytesRead: 1_048_576 } })).toBe("");
  });

  it("hashing a large file stays inside the call's time budget", () => {
    let now = 0;
    const clock = { nowMs: (): number => now++ };
    const timed = { clock, limits: { timeoutMs: 60 } };
    expect(atRoot(["status", "--porcelain"], timed)).toBe("");
    put(root, 1, TOUCHED);
    now = 0;
    expect(atRoot(["status", "--porcelain"], timed)).toBe("git_budget_exceeded: the read ran past its time budget");
  });

  it("the other verbs that only name paths answer too, and a diff of another file is not refused for the large one", () => {
    put(root, 1, TOUCHED);
    fs.writeFileSync(path.join(root, "notes.txt"), "two\n");
    for (const argv of [["ls-files", "-m"], ["diff", "--name-status"], ["diff"], ["diff", "HEAD"]]) {
      const expected = git(root, argv);
      expect(expected).toContain("notes.txt");
      expect(expected).not.toContain(BIG);
      expect(atRoot(argv)).toBe(expected);
    }
  });

  it("a diff that must show the large file's content still refuses by its size, and its name and status are read", () => {
    put(root, 2, TOUCHED);
    expect(atRoot(["diff", "--name-status"])).toBe(`M\t${BIG}\n`);
    for (const argv of [["diff"], ["diff", "--stat"]]) expect(atRoot(argv)).toMatch(/^git_budget_exceeded: /);
    put(root, 1, COMMITTED);
    fs.writeFileSync(path.join(root, "notes.txt"), picture(3));
    expect(atRoot(["diff"])).toBe("git_budget_exceeded: work-tree file notes.txt is over 8388608 bytes");
  });

  it("the content a diff shows is charged to the byte budget and is the content that was hashed", () => {
    const text = "changed line\n".repeat(2_000);
    fs.writeFileSync(path.join(root, "notes.txt"), text);
    const read = (maxBytesRead: number, altered: boolean): string => {
      const inner = new ConfinedWorkTreeFiles(root);
      const workTreeFiles = {
        stat: inner.stat.bind(inner),
        readLink: inner.readLink.bind(inner),
        listDir: inner.listDir.bind(inner),
        readFileInPieces: inner.readFileInPieces.bind(inner),
        readFile: (rel: string, max: number): Buffer | null => (altered && rel === "notes.txt" ? Buffer.from("later\n") : inner.readFile(rel, max)),
      };
      const opened = Repository.open(dirRepositoryFiles(repo.gitDir), testBudget({ maxBytesRead }), nodeZlibInflater);
      return outcome(() => runGitRead({ repo: opened, workTree: root, workTreeFiles }, ["diff"]));
    };
    expect(read(1_048_576, false)).toBe(git(root, ["diff"]));
    expect(read(text.length, false)).toMatch(/^git_budget_exceeded: /);
    expect(read(1_048_576, true)).toBe("git_read_failed: work-tree file notes.txt changed during the read");
  });
});

describe.runIf(CAN_READ_GIT)("workspaces-yqlx2: a work-tree file read in pieces", () => {
  it("gives the size first and then every byte in bounded pieces; an absent file gives nothing", () => {
    const files = new ConfinedWorkTreeFiles(root0());
    const sizes: number[] = [];
    const pieces: Buffer[] = [];
    expect(files.readFileInPieces("big.bin", { begin: (size) => { sizes.push(size); }, piece: (bytes) => { pieces.push(Buffer.from(bytes)); } })).toBe(true);
    expect(sizes).toEqual([200_000]);
    expect(Buffer.concat(pieces).equals(content)).toBe(true);
    expect(Math.max(...pieces.map((piece) => piece.length))).toBeLessThanOrEqual(65_536);
    expect(files.readFileInPieces("absent.bin", { begin: () => { sizes.push(-1); }, piece: () => { sizes.push(-2); } })).toBe(false);
    expect(sizes).toEqual([200_000]);
  });

  it("a file that shrinks while it is read is refused, never hashed short", () => {
    const files = new ConfinedWorkTreeFiles(root0());
    const file = path.join(root0(), "big.bin");
    const read = (): boolean => files.readFileInPieces("big.bin", { begin: () => { fs.truncateSync(file, 10); }, piece: () => undefined });
    expect(read).toThrow("work-tree file big.bin changed size during the read");
  });

  it("a secret path and a symbolic link are not read", () => {
    const files = new ConfinedWorkTreeFiles(root0());
    const seen: number[] = [];
    const sink = { begin: (size: number): void => { seen.push(size); }, piece: (): void => { seen.push(-1); } };
    fs.symlinkSync("big.bin", path.join(root0(), "link.bin"));
    expect(files.readFileInPieces("link.bin", sink)).toBe(false);
    fs.writeFileSync(path.join(root0(), "credentials.json"), "{}");
    expect(() => files.readFileInPieces("credentials.json", sink)).toThrow("secret_path_denied");
    expect(seen).toEqual([]);
  });

  let small: FixtureRepo | null = null;
  const content = Buffer.from(Array.from({ length: 200_000 }, (_value, index) => index % 251));
  function root0(): string {
    if (small === null) throw new Error("the fixture is not made");
    return fs.realpathSync.native(small.root);
  }
  beforeEach(() => {
    small?.cleanup();
    small = makeFixtureRepo();
    small.write("big.bin", content);
  });
  afterAll(() => { small?.cleanup(); });
});

describe("workspaces-yqlx2: the tool says how ws.gitRead is called", () => {
  const pi: unknown = createRequire(import.meta.url)("../assets/plugins/openrig-core/pi/code-mode-extension.cjs");
  const piDescription = typeof pi === "function" && "TOOL_DEFINITION" in pi ? JSON.stringify(pi.TOOL_DEFINITION) : "";

  it.each([["Codex and Agy", OPENRIG_CODE_EXEC_TOOL_SPEC.description], ["Pi", piDescription]])("%s: arguments are an array of strings, and status takes --porcelain or -s", (_name, description) => {
    expect(description).toMatch(/array of string arguments/);
    expect(description).toMatch(/status needs --porcelain or -s/);
  });
});
