import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { FilePathSafetyError, PathSafety } from "../src/domain/files/path-safety.js";
import { instanceCredentialPaths } from "../src/domain/instance-credential-paths.js";
import { userLoginPaths } from "../src/domain/user-login-paths.js";

const scratch: string[] = [];
afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "pwp3-paths-"));
  scratch.push(root);
  mkdirSync(join(root, "actual", "nested"), { recursive: true });
  mkdirSync(join(root, "links"));
  mkdirSync(join(root, "home"));
  symlinkSync(join(root, "actual", "nested"), join(root, "links", "jump"));
  return { root, pathViaLink: `${root}/links/jump/..`, actual: join(root, "actual") };
}

function refusal(fn: () => unknown): string {
  try { fn(); return "allowed"; } catch (error) { return error instanceof FilePathSafetyError ? error.code : `unexpected: ${String(error)}`; }
}

describe("OS path resolution through a symlink and dot-dot", () => {
  it("the node reader resolves link/.. as the OS does, not as lexical path normalization", () => {
    const f = fixture();
    writeFileSync(join(f.actual, "secret"), "physical");
    writeFileSync(join(f.root, "links", "secret"), "lexical decoy");
    const reader = createNodeFileIo().reader;
    expect(reader.realPath(`${f.pathViaLink}/secret`)).toBe(realpathSync.native(join(f.actual, "secret")));
    expect(reader.realPath(`${f.pathViaLink}/absent`)).toBeUndefined();
  });

  it("protects the real configured database and still serves a non-protected file", () => {
    const f = fixture();
    writeFileSync(join(f.actual, "instance.sqlite"), "private-db");
    writeFileSync(join(f.root, "links", "instance.sqlite"), "decoy-db");
    writeFileSync(join(f.root, "plain.md"), "plain");
    const io = createNodeFileIo();
    const safety = PathSafety.fromRaw(`all:${f.root}`, io.reader, instanceCredentialPaths(join(f.root, "home"), { dbPath: `${f.pathViaLink}/instance.sqlite`, transcriptsRoots: [], legacyRiggedHome: join(f.root, "legacy") }));
    expect(refusal(() => safety.resolveFile("all", "actual/instance.sqlite"))).toBe("path_protected");
    expect(safety.resolveFile("all", "plain.md")).toBe(realpathSync(join(f.root, "plain.md")));
  });

  it("protects a real transcript folder named through link/..", () => {
    const f = fixture();
    mkdirSync(join(f.actual, "panes"));
    mkdirSync(join(f.root, "links", "panes"));
    writeFileSync(join(f.actual, "panes", "seat.log"), "private transcript");
    const io = createNodeFileIo();
    const safety = PathSafety.fromRaw(`all:${f.root}`, io.reader, { files: [], folders: [`${f.pathViaLink}/panes`] });
    expect(refusal(() => safety.resolveFile("all", "actual/panes/seat.log"))).toBe("path_protected");
  });

  it("matches the instance writer's lexically resolved home through link/..", () => {
    const f = fixture();
    writeFileSync(join(f.root, "links", "terminal-token"), "lexical home");
    writeFileSync(join(f.actual, "terminal-token"), "other file");
    const paths = instanceCredentialPaths(f.pathViaLink, { dbPath: null, transcriptsRoots: [], legacyRiggedHome: join(f.root, "legacy") });
    const safety = PathSafety.fromRaw(`all:${f.root}`, createNodeFileIo().reader, paths);
    expect(refusal(() => safety.resolveFile("all", "links/terminal-token"))).toBe("path_protected");
    expect(refusal(() => safety.resolveFile("all", "actual/terminal-token"))).toBe("allowed");
  });

  it.each([
    ["Codex login", "codex", "auth.json"],
    ["Codex saved login", "codex", "auth-profiles/work.json"],
    ["Codex conversation", "codex", "sessions/work.jsonl"],
    ["Claude login", "claude", ".credentials.json"],
    ["Claude conversation", "claude", "projects/work.jsonl"],
    ["Pi login", "pi", "auth.json"],
    ["PDA token", "pda", "token"],
  ])("protects the physical %s named through link/..", (_name, kind, suffix) => {
    const f = fixture();
    for (const dir of [f.actual, join(f.root, "links")]) {
      const target = join(dir, suffix);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, "secret");
    }
    writeFileSync(join(f.root, "plain.md"), "plain");
    const raw = f.pathViaLink;
    const paths = userLoginPaths({
      userHome: join(f.root, "home"),
      codexHomes: kind === "codex" ? [raw] : [],
      claudeHomes: kind === "claude" ? [raw] : [],
      pdaTokenFiles: kind === "pda" ? [`${raw}/token`] : [],
      piOperatorLoginDir: kind === "pi" ? raw : null,
    });
    const safety = PathSafety.fromRaw(`all:${f.root}`, createNodeFileIo().reader, paths);
    expect(refusal(() => safety.resolveFile("all", `actual/${suffix}`))).toBe("path_protected");
    expect(refusal(() => safety.resolveFile("all", `links/${suffix}`))).toBe("path_protected");
    expect(refusal(() => safety.resolveFile("all", "plain.md"))).toBe("allowed");
  });
});
