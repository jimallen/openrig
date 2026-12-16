import { afterEach, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { localRead } from "../src/local-reading.js";
import { must } from "./helpers/must.js";

const home = fs.mkdtempSync(path.join(tmpdir(), "rig-local-reading-"));
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });

it("reads configured local sources with the HTTP reader's containment, binary and truncation contract", () => {
  const workspace = path.join(home, "workspace");
  fs.mkdirSync(path.join(workspace, "missions", "example", "slices", "01-one"), { recursive: true });
  fs.mkdirSync(path.join(workspace, "specs"));
  fs.writeFileSync(path.join(workspace, "SPEC.md"), "# Project\r\nCurrent local intent\n");
  fs.writeFileSync(path.join(home, "outside.md"), "must not read");
  fs.symlinkSync(path.join(home, "outside.md"), path.join(workspace, "escape.md"));
  fs.symlinkSync(path.join(workspace, "SPEC.md"), path.join(workspace, "alias.md"));
  fs.writeFileSync(path.join(workspace, "binary.md"), Buffer.from([0, 255, 42]));
  fs.writeFileSync(path.join(workspace, "large.md"), "x".repeat(1_048_577));
  vi.stubEnv("OPENRIG_HOME", home);
  vi.stubEnv("OPENRIG_WORKSPACE_ROOT", workspace);
  vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `workspace:${workspace}`);
  const roots = localRead({ op: "roots" }) as { entries: { label: string; root?: string; path?: string; error?: string }[] };
  expect(roots.entries.map((e) => e.label)).toEqual(["Project intent", "Specs", "Projects", "Missions and slices"]);
  expect(roots.entries[3]).toMatchObject({ root: "workspace", path: "missions" });
  const read = (name: string) => localRead({ op: "read", root: "workspace", path: name }) as { resolvedPath?: string; binary?: boolean; truncated?: boolean; truncatedAtBytes?: number; totalBytes?: number };
  expect(read("alias.md")).toMatchObject({ resolvedPath: "SPEC.md", binary: false, truncated: false });
  expect(read("binary.md").binary).toBe(true);
  expect(read("large.md")).toMatchObject({ truncated: true, truncatedAtBytes: 1_048_576, totalBytes: 1_048_577 });
  for (const name of ["escape.md", "../outside.md", "absent.md"]) expect(() => read(name)).toThrow();
  expect(() => localRead({ op: "list", root: "workspace", path: "../" })).toThrow();
  vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `other:${path.join(home, "elsewhere")}`);
  expect(must((localRead({ op: "roots" }) as { entries: { error?: string }[] }).entries[0], "first root entry").error).toContain("outside files.allowlist");
});

it("workspaces-lxf5 R5: refuses the instance's credential files under a root that holds OPENRIG_HOME; an ordinary file beside them reads", () => {
  fs.mkdirSync(path.join(home, "secrets"), { recursive: true });
  for (const name of ["terminal-token", "activity-hook-token", "activity-endpoint.json", "secrets/host-peer.token"]) fs.writeFileSync(path.join(home, name), `secret-${name}`);
  fs.writeFileSync(path.join(home, "ordinary.md"), "# ordinary\n");
  vi.stubEnv("OPENRIG_HOME", home);
  vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `home:${home}`);
  const read = (name: string) => localRead({ op: "read", root: "home", path: name }) as { content?: string };
  for (const name of ["terminal-token", "activity-hook-token", "activity-endpoint.json", "secrets/host-peer.token"]) {
    expect(() => read(name), name).toThrow(expect.objectContaining({ code: "path_protected" }));
  }
  expect(() => localRead({ op: "list", root: "home", path: "secrets" })).toThrow(expect.objectContaining({ code: "path_protected" }));
  expect(read("ordinary.md").content).toContain("# ordinary");
});

it("workspaces-lxf5 F2: refuses the home's database and the configured one (OPENRIG_DB), each with its sidecars; a file beside them reads", () => {
  const instance = path.join(home, "instance");
  const data = path.join(home, "data");
  fs.mkdirSync(instance, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  const databaseFiles = ["instance/openrig.sqlite", "instance/openrig.sqlite-wal", "data/custom.sqlite", "data/custom.sqlite-wal", "data/custom.sqlite-shm", "data/custom.sqlite-journal"];
  for (const name of databaseFiles) fs.writeFileSync(path.join(home, name), `secret-${name}`);
  fs.writeFileSync(path.join(data, "plain.md"), "# plain\n");
  vi.stubEnv("OPENRIG_HOME", instance);
  vi.stubEnv("OPENRIG_DB", path.join(data, "custom.sqlite"));
  vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `all:${home}`);
  const read = (name: string) => localRead({ op: "read", root: "all", path: name }) as { content?: string };
  for (const name of databaseFiles) expect(() => read(name), name).toThrow(expect.objectContaining({ code: "path_protected" }));
  expect(read("data/plain.md").content).toContain("# plain");
});

it("workspaces-70be: refuses the configured transcripts root (OPENRIG_TRANSCRIPTS_PATH) and the home's default for a read and a list; a file beside them reads", () => {
  const instance = path.join(home, "instance");
  const panes = path.join(home, "panes");
  for (const file of [path.join(instance, "transcripts", "rig", "qa.log"), path.join(panes, "rig", "impl.log")]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "secret-pane-output\n");
  }
  fs.writeFileSync(path.join(home, "plain.md"), "# plain\n");
  vi.stubEnv("OPENRIG_HOME", instance);
  vi.stubEnv("OPENRIG_TRANSCRIPTS_PATH", panes);
  vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `all:${home}`);
  for (const name of ["panes/rig/impl.log", "instance/transcripts/rig/qa.log"]) {
    expect(() => localRead({ op: "read", root: "all", path: name }), name).toThrow(expect.objectContaining({ code: "path_protected" }));
  }
  for (const folder of ["panes", "instance/transcripts"]) {
    expect(() => localRead({ op: "list", root: "all", path: folder }), folder).toThrow(expect.objectContaining({ code: "path_protected" }));
  }
  expect((localRead({ op: "read", root: "all", path: "plain.md" }) as { content?: string }).content).toContain("# plain");
});

it("workspaces-70be: refuses the legacy transcripts root the compatible state path falls back to (~/.rigged/transcripts)", () => {
  const instance = path.join(home, "instance");
  const userHome = path.join(home, "user");
  const legacyLog = path.join(userHome, ".rigged", "transcripts", "rig", "impl.log");
  fs.mkdirSync(instance, { recursive: true });
  fs.mkdirSync(path.dirname(legacyLog), { recursive: true });
  fs.writeFileSync(legacyLog, "secret-legacy-pane-output\n");
  fs.writeFileSync(path.join(userHome, "plain.md"), "# plain\n");
  vi.stubEnv("HOME", userHome);
  vi.stubEnv("OPENRIG_HOME", instance);
  vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `user:${userHome}`);
  expect(() => localRead({ op: "read", root: "user", path: ".rigged/transcripts/rig/impl.log" })).toThrow(expect.objectContaining({ code: "path_protected" }));
  expect((localRead({ op: "read", root: "user", path: "plain.md" }) as { content?: string }).content).toContain("# plain");
});

// workspaces-70be review F001: `rig daemon start` run from <p> with a relative transcripts.path or db.path puts the folder under <p>
// (daemon-lifecycle.ts rebases it there). A reader in another folder <q> cannot know <p>: resolving the value against its own cwd would
// protect <q>/tx and leave <p>/tx readable. So every local read is refused, naming the key, and nothing under <p> is returned.
it.each([
  ["transcripts.path", "OPENRIG_TRANSCRIPTS_PATH", "tx", "tx/rig/impl.log"],
  ["db.path", "OPENRIG_DB", "custom.sqlite", "custom.sqlite"],
])("workspaces-70be F001: a relative %s refuses every local read from another folder than the daemon's, naming the key", (key, envName, value, secretRel) => {
  const startedIn = path.join(home, "p");
  const readerIn = path.join(home, "q");
  const instance = path.join(home, "instance");
  fs.mkdirSync(path.dirname(path.join(startedIn, secretRel)), { recursive: true });
  fs.mkdirSync(path.join(readerIn, path.dirname(secretRel)), { recursive: true });
  fs.mkdirSync(instance, { recursive: true });
  fs.writeFileSync(path.join(startedIn, secretRel), "secret-daemon-folder\n");
  fs.writeFileSync(path.join(readerIn, secretRel), "decoy-reader-folder\n");
  fs.writeFileSync(path.join(home, "plain.md"), "# plain\n");
  vi.stubEnv("OPENRIG_HOME", instance);
  vi.stubEnv(envName, value);
  vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `all:${home}`);
  const before = process.cwd();
  process.chdir(readerIn);
  try {
    for (const request of [
      { op: "read" as const, root: "all", path: `p/${secretRel}` },
      { op: "list" as const, root: "all", path: "p" },
      { op: "read" as const, root: "all", path: "plain.md" },
      { op: "roots" as const },
    ]) {
      let thrown: unknown;
      let result: unknown;
      try { result = localRead(request); } catch (error) { thrown = error; }
      expect(JSON.stringify(result ?? null), `${request.op} ${request.path ?? ""}`).not.toContain("secret-");
      expect(thrown, `${request.op} ${request.path ?? ""}`).toBeInstanceOf(Error);
      expect((thrown as Error).message, `${request.op} ${request.path ?? ""}`).toContain(`${key} is the relative path "${value}"`);
    }
  } finally {
    process.chdir(before);
  }
});

it("workspaces-70be N1: refuses legacy ~/.rigged/transcripts while the home's own transcripts folder exists", () => {
  const instance = path.join(home, "instance-n1");
  const userHome = path.join(home, "user-n1");
  const legacyLog = path.join(userHome, ".rigged", "transcripts", "rig", "impl.log");
  fs.mkdirSync(path.join(instance, "transcripts"), { recursive: true });
  fs.mkdirSync(path.dirname(legacyLog), { recursive: true });
  fs.writeFileSync(legacyLog, "secret-legacy-pane-output\n");
  fs.writeFileSync(path.join(userHome, "plain.md"), "# plain\n");
  vi.stubEnv("HOME", userHome);
  vi.stubEnv("OPENRIG_HOME", instance);
  vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `user:${userHome}`);
  expect(() => localRead({ op: "read", root: "user", path: ".rigged/transcripts/rig/impl.log" })).toThrow(expect.objectContaining({ code: "path_protected" }));
  expect(() => localRead({ op: "list", root: "user", path: ".rigged/transcripts" })).toThrow(expect.objectContaining({ code: "path_protected" }));
  expect((localRead({ op: "read", root: "user", path: "plain.md" }) as { content?: string }).content).toContain("# plain");
});

it("protects the physical database and normalized transcript folder through symlink and dot-dot", () => {
  const instance = path.join(home, "instance");
  const actual = path.join(home, "actual");
  const links = path.join(home, "links");
  fs.mkdirSync(instance, { recursive: true });
  fs.mkdirSync(path.join(actual, "nested"), { recursive: true });
  fs.mkdirSync(path.join(links, "panes"), { recursive: true });
  fs.symlinkSync(path.join(actual, "nested"), path.join(links, "jump"));
  fs.symlinkSync(path.join(actual, "private.sqlite"), path.join(home, "db-alias"));
  fs.symlinkSync(path.join(links, "panes"), path.join(home, "pane-alias"));
  fs.writeFileSync(path.join(actual, "private.sqlite"), "private database");
  fs.writeFileSync(path.join(links, "panes", "seat.log"), "private transcript");
  fs.writeFileSync(path.join(home, "plain.md"), "ordinary");
  vi.stubEnv("OPENRIG_HOME", instance);
  vi.stubEnv("OPENRIG_DB", `${home}/links/jump/../private.sqlite`);
  vi.stubEnv("OPENRIG_TRANSCRIPTS_PATH", `${home}/links/jump/../panes`);
  vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `all:${home}`);
  for (const file of ["actual/private.sqlite", "db-alias", "links/panes/seat.log", "pane-alias/seat.log"]) {
    expect(() => localRead({ op: "read", root: "all", path: file }), file).toThrow(expect.objectContaining({ code: "path_protected" }));
  }
  expect((localRead({ op: "read", root: "all", path: "plain.md" }) as { content?: string }).content).toContain("ordinary");
});

it.each([
  "codex/auth.json", "codex/config.toml", "codex/auth-profiles/work.json", "codex/sessions/work.jsonl",
  "claude/.credentials.json", "claude/.claude.json", "claude/projects/work.jsonl",
])("protects physical and lexical runtime path %s through symlink and dot-dot", (file) => {
  const instance = path.join(home, "instance");
  fs.mkdirSync(instance, { recursive: true });
  fs.mkdirSync(path.join(home, "actual", "nested"), { recursive: true });
  fs.mkdirSync(path.join(home, "links"));
  fs.symlinkSync(path.join(home, "actual", "nested"), path.join(home, "links", "jump"));
  for (const location of ["actual", "links"]) {
    const target = path.join(home, location, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "secret");
  }
  fs.writeFileSync(path.join(home, "plain.md"), "ordinary");
  const raw = `${home}/links/jump/..`;
  vi.stubEnv("OPENRIG_HOME", instance);
  vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `all:${home}`);
  vi.stubEnv("CODEX_HOME", `${raw}/codex`);
  vi.stubEnv("CLAUDE_CONFIG_DIR", `${raw}/claude`);
  vi.stubEnv("OPENRIG_PI_OPERATOR_LOGIN_DIR", `${raw}/pi`);
  for (const location of ["actual", "links"]) {
    expect(() => localRead({ op: "read", root: "all", path: `${location}/${file}` }), `${location}/${file}`).toThrow(expect.objectContaining({ code: "path_protected" }));
  }
  expect((localRead({ op: "read", root: "all", path: "plain.md" }) as { content?: string }).content).toContain("ordinary");
});

it.each(["auth.json", "models.json"])("protects Pi %s through a valid linked operator directory and its real path", (file) => {
  fs.mkdirSync(path.join(home, "instance"), { recursive: true });
  fs.mkdirSync(path.join(home, "real", "pi"), { recursive: true });
  fs.mkdirSync(path.join(home, "links"));
  fs.writeFileSync(path.join(home, "real", "pi", file), "secret");
  fs.writeFileSync(path.join(home, "plain.md"), "ordinary");
  fs.symlinkSync(path.join(home, "real", "pi"), path.join(home, "links", "pi"));
  vi.stubEnv("OPENRIG_HOME", path.join(home, "instance"));
  vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `all:${home}`);
  vi.stubEnv("OPENRIG_PI_OPERATOR_LOGIN_DIR", path.join(home, "links", "pi"));
  for (const location of ["links/pi", "real/pi"]) {
    expect(() => localRead({ op: "read", root: "all", path: `${location}/${file}` }), location).toThrow(expect.objectContaining({ code: "path_protected" }));
  }
  expect((localRead({ op: "read", root: "all", path: "plain.md" }) as { content?: string }).content).toContain("ordinary");
});

it("workspaces-54w6: a launch record resolves relative transcript and database paths while protecting both", () => {
  const instance = path.join(home, "instance-54w6");
  const started = path.join(home, "started-54w6");
  const reader = path.join(home, "reader-54w6");
  fs.mkdirSync(instance, { recursive: true });
  fs.mkdirSync(path.join(started, "tx", "rig"), { recursive: true });
  fs.mkdirSync(reader, { recursive: true });
  fs.writeFileSync(path.join(started, "tx", "rig", "pane.log"), "private transcript");
  fs.writeFileSync(path.join(started, "data.sqlite"), "private database");
  fs.writeFileSync(path.join(home, "plain.md"), "ordinary");
  fs.writeFileSync(path.join(instance, "daemon.json"), JSON.stringify({ db: path.join(started, "data.sqlite"), launchCwd: started, resolvedDb: path.join(started, "data.sqlite"), transcriptsRoot: path.join(started, "tx") }));
  vi.stubEnv("OPENRIG_HOME", instance);
  vi.stubEnv("OPENRIG_TRANSCRIPTS_PATH", "tx");
  vi.stubEnv("OPENRIG_DB", "data.sqlite");
  vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `all:${home}`);
  const previous = process.cwd();
  process.chdir(reader);
  try {
    expect((localRead({ op: "read", root: "all", path: "plain.md" }) as { content?: string }).content).toContain("ordinary");
    for (const name of ["started-54w6/tx/rig/pane.log", "started-54w6/data.sqlite"]) {
      expect(() => localRead({ op: "read", root: "all", path: name }), name).toThrow(expect.objectContaining({ code: "path_protected" }));
    }
  } finally { process.chdir(previous); }
});


it("workspaces-54w6: a refused or mismatched record cannot anchor a relative transcript path", () => {
  const instance = path.join(home, "instance-54w6-refused");
  const start = path.join(home, "start-54w6-refused");
  fs.mkdirSync(instance, { recursive: true });
  fs.mkdirSync(start, { recursive: true });
  vi.stubEnv("OPENRIG_HOME", instance);
  vi.stubEnv("OPENRIG_TRANSCRIPTS_PATH", "tx");
  vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `all:${home}`);
  const record = path.join(instance, "daemon.json");
  const payload = JSON.stringify({ launchCwd: start, transcriptsRoot: path.join(start, "other") });
  fs.writeFileSync(record, payload);
  expect(() => localRead({ op: "roots" })).toThrow(/transcripts.path is the relative path/);
  fs.rmSync(record);
  const target = path.join(home, "linked-record.json");
  fs.writeFileSync(target, JSON.stringify({ launchCwd: start, transcriptsRoot: path.join(start, "tx") }));
  fs.symlinkSync(target, record);
  expect(() => localRead({ op: "roots" })).toThrow(/transcripts.path is the relative path/);
});

it("workspaces-54w6: a changed absolute configuration does not expose the daemon's recorded files", () => {
  const instance = path.join(home, "instance-54w6-changed");
  const old = path.join(home, "old-54w6");
  const current = path.join(home, "new-54w6");
  const database = path.join(home, "old-db-54w6");
  fs.mkdirSync(instance, { recursive: true });
  fs.mkdirSync(old, { recursive: true });
  fs.mkdirSync(current, { recursive: true });
  fs.mkdirSync(database, { recursive: true });
  fs.writeFileSync(path.join(old, "pane.log"), "private transcript");
  fs.writeFileSync(path.join(database, "data.sqlite"), "private database");
  fs.writeFileSync(path.join(instance, "daemon.json"), JSON.stringify({ launchCwd: home, resolvedDb: path.join(database, "data.sqlite"), transcriptsRoot: old }));
  vi.stubEnv("OPENRIG_HOME", instance);
  vi.stubEnv("OPENRIG_TRANSCRIPTS_PATH", current);
  vi.stubEnv("OPENRIG_DB", path.join(current, "data.sqlite"));
  vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `all:${home}`);
  for (const name of ["old-54w6/pane.log", "old-db-54w6/data.sqlite"]) {
    expect(() => localRead({ op: "read", root: "all", path: name }), name).toThrow(expect.objectContaining({ code: "path_protected" }));
  }
});
