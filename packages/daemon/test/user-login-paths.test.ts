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
  userHome: "/u",
  codexHomes: ["/u/.codex"],
  claudeHomes: ["/u/.claude", "/seats/impl"],
  piOperatorLoginDir: "/op/pi-agent",
  xdgConfigHome: undefined,
};

describe("workspaces-oqgv: userLoginPaths", () => {
  it("lists runtime login files, saved logins and conversation folders once each", () => {
    expect(userLoginPaths({ ...at, claudeHomes: [...at.claudeHomes, "/u/.claude/"] })).toEqual({
      files: [
        "/u/.codex/auth.json", "/u/.codex/config.toml",
        "/u/.claude/.credentials.json", "/u/.claude/.claude.json", "/seats/impl/.credentials.json", "/seats/impl/.claude.json",
        "/u/.claude.json",
        "/u/.pi-durable/token",
        "/u/.gemini/config/mcp_config.json",
        "/op/pi-agent/auth.json", "/op/pi-agent/models.json", "/u/.pi/agent/auth.json", "/u/.pi/agent/models.json",
      ],
      folders: ["/u/.codex/auth-profiles", "/u/.codex/sessions", "/u/.claude/projects", "/seats/impl/projects", "/u/.gemini/antigravity-cli", "/u/.config/antigravity"],
    });
  });

  it("lists every Codex and Claude home it is given, each Codex home's saved logins folder included", () => {
    const paths = userLoginPaths({ ...at, codexHomes: ["/elsewhere/codex", "/u/.codex"], claudeHomes: ["/elsewhere/claude", "/u/.claude"] });
    expect(paths.files).toEqual(expect.arrayContaining([
      "/elsewhere/codex/auth.json", "/elsewhere/codex/config.toml", "/u/.codex/auth.json", "/u/.codex/config.toml",
      "/elsewhere/claude/.credentials.json", "/elsewhere/claude/.claude.json", "/u/.claude/.credentials.json", "/u/.claude/.claude.json", "/u/.claude.json",
      "/u/.pi-durable/token",
    ]));
    expect(paths.folders).toEqual(["/elsewhere/codex/auth-profiles", "/u/.codex/auth-profiles", "/elsewhere/codex/sessions", "/u/.codex/sessions", "/elsewhere/claude/projects", "/u/.claude/projects", "/u/.gemini/antigravity-cli", "/u/.config/antigravity"]);
  });

  it("protects both Pi login files in the runtime override alongside the defaults", () => {
    const files = userLoginPaths({ ...at, piRuntimeAgentDir: "/custom/pi" }).files;
    expect(files).toEqual(expect.arrayContaining(["/custom/pi/auth.json", "/custom/pi/models.json", "/u/.pi/agent/auth.json", "/op/pi-agent/auth.json"]));
  });

  it.each([["~/agent-data", "/u/agent-data"], ["~", "/u"], ["file:///var/pi%20data", "/var/pi data"]])("places Pi override %s as %s", (input, expected) => {
    const files = userLoginPaths({ ...at, piRuntimeAgentDir: input }).files;
    expect(files).toEqual(expect.arrayContaining([`${expected}/auth.json`, `${expected}/models.json`]));
  });

  it("an empty Pi runtime override means Pi's default, as Pi reads it", () => {
    expect(userLoginPaths({ ...at, piRuntimeAgentDir: "" }).files).toEqual(userLoginPaths(at).files);
  });

  it("refuses an unplaceable Pi runtime override", () => {
    expect(() => userLoginPaths({ ...at, piRuntimeAgentDir: "relative/pi" })).toThrow(/PI_CODING_AGENT_DIR/);
    expect(() => userLoginPaths({ ...at, piRuntimeAgentDir: "relative/pi" })).toThrow(RelativeUserLoginLocationError);
    expect(() => userLoginPaths({ ...at, piRuntimeAgentDir: "file://host/not-local" })).toThrow(RelativeUserLoginLocationError);
  });

  it("names every shared file the seat credential links point at, and only those", () => {
    const shared = Object.values(SEAT_CREDENTIAL_LINKS).map((link) => `${link.runtime}:${link.sharedFile}`).sort();
    expect([...CODEX_LOGIN_FILES.map((f) => `codex:<CODEX_HOME>/${f}`), ...PI_OPERATOR_LOGIN_FILES.map((f) => `pi:<pi.operator_login_dir>/${f}`)].sort()).toEqual(shared);
  });

  it("names no operator Pi login when the host declares none, and still the default Pi login", () => {
    const files = userLoginPaths({ ...at, piOperatorLoginDir: null }).files;
    expect(files.filter((f) => f.startsWith("/op/"))).toEqual([]);
    expect(files).toEqual(expect.arrayContaining(["/u/.pi/agent/auth.json", "/u/.pi/agent/models.json"]));
  });

  it.each([
    ["userHome", { userHome: "u" }],
    ["userHome", { userHome: "" }],
    ["codexHomes", { codexHomes: ["/u/.codex", ".codex"] }],
    ["claudeHomes", { claudeHomes: ["/u/.claude", "rel"] }],
    ["claudeHomes", { claudeHomes: [""] }],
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
