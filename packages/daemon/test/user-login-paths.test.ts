// workspaces-oqgv: the user's runtime logins as the domain lists them, and the protected-paths source PathSafety asks at every check.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FilePathSafetyError,
  PathSafety,
  isProtectedPathsInput,
  mergeProtectedPaths,
  type ProtectedPathsSource,
} from "../src/domain/files/path-safety.js";
import { CODEX_LOGIN_FILES, PI_OPERATOR_LOGIN_FILES, RelativeUserLoginLocationError, userLoginPaths, type UserLoginLocations } from "../src/domain/user-login-paths.js";
import { SEAT_CREDENTIAL_LINKS } from "../src/domain/credential-file.js";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";

const at: UserLoginLocations = {
  codexHome: "/u/.codex",
  claudeHomes: ["/u/.claude", "/seats/impl"],
  pdaTokenFile: "/u/.pi-durable/token",
  piOperatorLoginDir: "/u/.pi/agent",
};

describe("workspaces-oqgv: userLoginPaths", () => {
  it("lists each runtime's login files at the locations given, once each, and no folder", () => {
    expect(userLoginPaths({ ...at, claudeHomes: [...at.claudeHomes, "/u/.claude/"] })).toEqual({
      files: [
        "/u/.codex/auth.json", "/u/.codex/config.toml",
        "/u/.claude/.credentials.json", "/seats/impl/.credentials.json",
        "/u/.pi-durable/token",
        "/u/.pi/agent/auth.json", "/u/.pi/agent/models.json",
      ],
      folders: [],
    });
  });

  it("names every shared file the seat credential links point at, and only those", () => {
    const shared = Object.values(SEAT_CREDENTIAL_LINKS).map((link) => `${link.runtime}:${link.sharedFile}`).sort();
    expect([...CODEX_LOGIN_FILES.map((f) => `codex:<CODEX_HOME>/${f}`), ...PI_OPERATOR_LOGIN_FILES.map((f) => `pi:<pi.operator_login_dir>/${f}`)].sort()).toEqual(shared);
  });

  it("names no operator Pi login when the host declares none", () => {
    expect(userLoginPaths({ ...at, piOperatorLoginDir: null }).files.filter((f) => f.startsWith("/u/.pi/"))).toEqual([]);
  });

  it.each([
    ["codexHome", { codexHome: ".codex" }],
    ["claudeHomes", { claudeHomes: ["/u/.claude", "rel"] }],
    ["claudeHomes", { claudeHomes: [""] }],
    ["pdaTokenFile", { pdaTokenFile: "token" }],
    ["piOperatorLoginDir", { piOperatorLoginDir: "agent" }],
  ] as const)("a relative or empty %s throws, naming the location", (location, change) => {
    let thrown: unknown;
    try { userLoginPaths({ ...at, ...change }); } catch (err) { thrown = err; }
    expect(thrown).toBeInstanceOf(RelativeUserLoginLocationError);
    expect(thrown).toMatchObject({ location });
  });
});

describe("workspaces-oqgv: a protected-paths source", () => {
  const scratch: string[] = [];
  afterEach(() => { for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true }); });

  function rootWith(files: string[]): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "oqgv-source-")));
    scratch.push(root);
    for (const name of files) { mkdirSync(join(root, name, ".."), { recursive: true }); writeFileSync(join(root, name), name); }
    return root;
  }

  it("is asked at every check: a file it adds later is refused from then on", () => {
    const root = rootWith(["login.json", "plain.md"]);
    let files: string[] = [];
    const source: ProtectedPathsSource = { current: () => ({ files, folders: [] }) };
    const safety = new PathSafety([{ name: "r", canonicalPath: root }], createNodeFileIo().reader, source);
    expect(safety.resolveFile("r", "login.json")).toBe(join(root, "login.json"));
    files = [join(root, "login.json")];
    expect(() => safety.resolveFile("r", "login.json")).toThrow(expect.objectContaining({ code: "path_protected" }));
    expect(safety.withAllowlist([{ name: "r", canonicalPath: root }]).resolveFile("r", "plain.md")).toBe(join(root, "plain.md"));
  });

  it("that cannot build its list refuses every path as path_protected, naming why", () => {
    const root = rootWith(["plain.md"]);
    const source: ProtectedPathsSource = { current: () => { throw new Error("the seat homes could not be read"); } };
    const safety = new PathSafety([{ name: "r", canonicalPath: root }], createNodeFileIo().reader, source);
    for (const resolve of [() => safety.resolveFile("r", "plain.md"), () => safety.resolveDirectory("r", ""), () => safety.resolvePath("r", "new.md")]) {
      let thrown: unknown;
      try { resolve(); } catch (err) { thrown = err; }
      expect(thrown).toBeInstanceOf(FilePathSafetyError);
      expect(thrown).toMatchObject({ code: "path_protected" });
      expect((thrown as Error).message).toContain("the seat homes could not be read");
    }
  });

  it("isProtectedPathsInput takes a fixed list or a source, and nothing else", () => {
    expect(isProtectedPathsInput({ files: [], folders: [] })).toBe(true);
    expect(isProtectedPathsInput({ current: () => ({ files: [], folders: [] }) })).toBe(true);
    for (const value of [null, undefined, {}, { current: 1 }, { files: [] }]) expect(isProtectedPathsInput(value)).toBe(false);
  });

  it("mergeProtectedPaths keeps every file and folder of every part, once", () => {
    expect(mergeProtectedPaths({ files: ["/a", "/b"], folders: ["/d"] }, { files: ["/b", "/c"], folders: ["/d", "/e"] }))
      .toEqual({ files: ["/a", "/b", "/c"], folders: ["/d", "/e"] });
  });
});
