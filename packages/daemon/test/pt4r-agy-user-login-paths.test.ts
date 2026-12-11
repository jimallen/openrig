// workspaces-pt4r: the operator's Antigravity (agy) login and conversations are user logins the file routes refuse, under an allowlist
// root over the user's HOME, at the default config folder and at XDG_CONFIG_HOME; a seat's own HOME stays refused through the instance list.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PathSafety, mergeProtectedPaths } from "../src/domain/files/path-safety.js";
import { instanceCredentialPaths } from "../src/domain/instance-credential-paths.js";
import { AGY_CLI_FOLDER, AGY_CONFIG_FOLDER, AGY_MCP_CONFIG_FILE, RelativeUserLoginLocationError, userLoginPaths, type UserLoginLocations } from "../src/domain/user-login-paths.js";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";

const at: UserLoginLocations = { userHome: "/u", codexHomes: [], claudeHomes: [], piOperatorLoginDir: null, xdgConfigHome: undefined };

describe("workspaces-pt4r: userLoginPaths lists agy's folders", () => {
  it("names agy's CLI folder under HOME and its config folder under ~/.config", () => {
    expect(AGY_CLI_FOLDER).toBe(join(".gemini", "antigravity-cli"));
    expect(AGY_CONFIG_FOLDER).toBe("antigravity");
    expect(userLoginPaths(at).folders).toEqual(expect.arrayContaining(["/u/.gemini/antigravity-cli", "/u/.config/antigravity"]));
  });

  it("names agy's MCP config under HOME as a login file, as Claude Code's ~/.claude.json is", () => {
    expect(AGY_MCP_CONFIG_FILE).toBe(join(".gemini", "config", "mcp_config.json"));
    expect(userLoginPaths(at).files).toEqual(expect.arrayContaining(["/u/.gemini/config/mcp_config.json"]));
  });

  it("adds the config folder under XDG_CONFIG_HOME beside the default one", () => {
    const folders = userLoginPaths({ ...at, xdgConfigHome: "/xdg" }).folders;
    expect(folders).toEqual(expect.arrayContaining(["/xdg/antigravity", "/u/.config/antigravity", "/u/.gemini/antigravity-cli"]));
  });

  it("an empty XDG_CONFIG_HOME means the default, as agy reads it", () => {
    expect(userLoginPaths({ ...at, xdgConfigHome: "" })).toEqual(userLoginPaths(at));
  });

  it("a relative XDG_CONFIG_HOME throws, naming it", () => {
    let thrown: unknown;
    try { userLoginPaths({ ...at, xdgConfigHome: "rel/config" }); } catch (err) { thrown = err; }
    expect(thrown).toBeInstanceOf(RelativeUserLoginLocationError);
    expect(thrown).toMatchObject({ location: "xdgConfigHome" });
    expect((thrown as Error).message).toContain("XDG_CONFIG_HOME");
  });
});

describe("workspaces-pt4r: the file routes refuse agy's logins and conversations", () => {
  const scratch: string[] = [];
  afterEach(() => { for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true }); });

  const cid = "0b6f6f8e-4a59-4c1e-9d3a-2f3c1a7e5b10";
  const operatorFiles = [
    `home/.gemini/antigravity-cli/conversations/${cid}.db`,
    `home/.gemini/antigravity-cli/conversations/${cid}.pb`,
    `home/.gemini/antigravity-cli/brain/${cid}/transcript.md`,
    `home/.gemini/antigravity-cli/implicit/${cid}.pb`,
    "home/.gemini/antigravity-cli/conversation_summaries.db",
    "home/.gemini/antigravity-cli/history.jsonl",
    "home/.gemini/antigravity-cli/jetski_state.pbtxt",
    "home/.gemini/antigravity-cli/installation_id",
    "home/.gemini/config/mcp_config.json",
    "home/.config/antigravity/credential-user-scope",
    "home/.config/antigravity/plugin-secrets.json",
    "xdg/antigravity/credential-user-scope",
    "xdg/antigravity/plugin-secrets.json",
  ];
  const seatFiles = [
    `home/.openrig/state/agy/impl@r/home/.gemini/antigravity-cli/conversations/${cid}.db`,
    "home/.openrig/state/agy/impl@r/home/.config/antigravity/credential-user-scope",
    "home/.openrig/state/agy/impl@r/home/.gemini/config/mcp_config.json",
    "home/.openrig/state/agy/impl@r/workspace/.agents/mcp_config.json",
  ];
  const ordinary = ["home/.gemini/config/skills/note/SKILL.md", "home/.config/other-tool/settings.json", "home/notes.md"];

  function fixture(): { root: string; safety: PathSafety } {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pt4r-")));
    scratch.push(root);
    for (const name of [...operatorFiles, ...seatFiles, ...ordinary]) {
      mkdirSync(join(root, name, ".."), { recursive: true });
      writeFileSync(join(root, name), name);
    }
    const home = join(root, "home");
    const protectedPaths = mergeProtectedPaths(
      instanceCredentialPaths(join(home, ".openrig"), { dbPath: null, transcriptsRoots: [], legacyRiggedHome: join(home, ".openrig-legacy") }),
      userLoginPaths({ userHome: home, codexHomes: [], claudeHomes: [], piOperatorLoginDir: null, xdgConfigHome: join(root, "xdg") }),
    );
    return { root, safety: new PathSafety([{ name: "all", canonicalPath: root }], createNodeFileIo().reader, protectedPaths) };
  }

  it.each([...operatorFiles, ...seatFiles])("refuses %s for read and for write", (name) => {
    const { safety } = fixture();
    expect(() => safety.resolveFile("all", name)).toThrow(expect.objectContaining({ code: "path_protected" }));
    expect(() => safety.resolvePath("all", name)).toThrow(expect.objectContaining({ code: "path_protected" }));
  });

  it("refuses a new file and a listing inside agy's folders", () => {
    const { safety } = fixture();
    expect(() => safety.resolvePath("all", `home/.gemini/antigravity-cli/conversations/${cid}-new.db`)).toThrow(expect.objectContaining({ code: "path_protected" }));
    expect(() => safety.resolveDirectory("all", "home/.gemini/antigravity-cli/brain")).toThrow(expect.objectContaining({ code: "path_protected" }));
    expect(() => safety.resolveDirectory("all", "xdg/antigravity")).toThrow(expect.objectContaining({ code: "path_protected" }));
  });

  it.each(ordinary)("still serves %s", (name) => {
    const { root, safety } = fixture();
    expect(readFileSync(safety.resolveFile("all", name), "utf-8")).toBe(name);
    expect(safety.resolveFile("all", name)).toBe(join(root, name));
  });
});

describe("workspaces-pt4r: every consumer passes XDG_CONFIG_HOME", () => {
  it("the daemon's protected-paths source passes this process's XDG_CONFIG_HOME", () => {
    const startup = readFileSync(join(import.meta.dirname, "../src/startup.ts"), "utf-8");
    const call = startup.slice(startup.indexOf("mergeProtectedPaths(instancePaths, userLoginPaths({"));
    expect(call.slice(0, call.indexOf("}));"))).toContain("xdgConfigHome: process.env[\"XDG_CONFIG_HOME\"]");
  });
});
