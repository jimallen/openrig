import { afterEach, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { localRead } from "../src/local-reading.js";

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
  const roots = localRead({ op: "roots" }) as any;
  expect(roots.entries.map((e: any) => e.label)).toEqual(["Project intent", "Specs", "Projects", "Missions and slices"]);
  expect(roots.entries[3]).toMatchObject({ root: "workspace", path: "missions" });
  const read = (name: string) => localRead({ op: "read", root: "workspace", path: name }) as any;
  expect(read("alias.md")).toMatchObject({ resolvedPath: "SPEC.md", binary: false, truncated: false });
  expect(read("binary.md").binary).toBe(true);
  expect(read("large.md")).toMatchObject({ truncated: true, truncatedAtBytes: 1_048_576, totalBytes: 1_048_577 });
  for (const name of ["escape.md", "../outside.md", "absent.md"]) expect(() => read(name)).toThrow();
  expect(() => localRead({ op: "list", root: "workspace", path: "../" })).toThrow();
  vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `other:${path.join(home, "elsewhere")}`);
  expect((localRead({ op: "roots" }) as any).entries[0].error).toContain("outside files.allowlist");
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
  const protectedCode = expect.objectContaining({ code: "path_protected" });
  for (const name of ["panes/rig/impl.log", "instance/transcripts/rig/qa.log"]) {
    expect(() => localRead({ op: "read", root: "all", path: name }), name).toThrow(protectedCode);
  }
  for (const folder of ["panes", "instance/transcripts"]) {
    expect(() => localRead({ op: "list", root: "all", path: folder }), folder).toThrow(protectedCode);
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
