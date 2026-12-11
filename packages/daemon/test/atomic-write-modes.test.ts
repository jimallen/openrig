import { afterEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { NodeFileReader, NodeFileWriter } from "../src/adapters/node-file-io.js";
import { NodeSettingsFile } from "../src/adapters/node-settings-file.js";

const observed = vi.hoisted(() => ({ active: false, stagingMode: undefined as number | undefined, createModes: [] as number[] }));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs") & { default: typeof import("node:fs") }>();
  const writeFileSync = (...args: Parameters<typeof fs.writeFileSync>) => {
    if (observed.active && typeof args[0] === "number") observed.stagingMode = actual.fstatSync(args[0]).mode & 0o777;
    return actual.writeFileSync(...args);
  };
  // The mode each file is created with (openSync's third argument), recorded while a row observes.
  const openSync = (...args: Parameters<typeof fs.openSync>) => {
    if (observed.active && typeof args[2] === "number") observed.createModes.push(args[2]);
    return actual.openSync(...args);
  };
  return { ...actual, writeFileSync, openSync, default: { ...actual.default, writeFileSync, openSync } };
});

let dir: string | undefined;
afterEach(() => {
  observed.active = false;
  observed.stagingMode = undefined;
  observed.createModes = [];
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

it.skipIf(process.platform === "win32").each([
  ["file writer", 0o022, 0o644], ["file writer", 0o077, 0o600],
  ["settings writer", 0o022, 0o644], ["settings writer", 0o077, 0o600],
] as const)("%s keeps staged bytes private and publishes the umask mode (%o)", (kind, mask, expected) => {
  dir = fs.mkdtempSync(join(tmpdir(), "openrig-atomic-mode-"));
  const target = join(dir, "new-file");
  const previous = process.umask(mask);
  observed.active = true;
  try {
    if (kind === "file writer") expect(new NodeFileWriter().createExclusively(target, "content")).toEqual({ kind: "created" });
    else new NodeSettingsFile(target).write("content");
  } finally {
    process.umask(previous);
  }
  expect(observed.stagingMode).toBe(0o600 & ~mask);
  expect(fs.statSync(target).mode & 0o777).toBe(expected);
});

// workspaces-oi4t.9 (no-deprecated, process.umask): the writers never read the umask. A new file is created 0666 so the OS applies the umask
// or the directory's default ACL, made 0600 before its first byte, and given the created mode back; a replaced file is staged 0600 from the
// start. Pins (a)-(d) of the 09:01Z ruling.

it.skipIf(process.platform === "win32").each([["file writer"], ["settings writer"]] as const)(
  "%s replacing an existing 0640 file creates the temp at 0600, stages at 0600, and keeps 0640 (b, c)", (kind) => {
    dir = fs.mkdtempSync(join(tmpdir(), "openrig-atomic-mode-"));
    const target = join(dir, "existing");
    fs.writeFileSync(target, "old");
    fs.chmodSync(target, 0o640);
    observed.active = true;
    if (kind === "file writer") {
      const read = new NodeFileReader().snapshot(target);
      if (read.kind !== "read") throw new Error(`snapshot: ${read.message}`);
      observed.createModes = [];
      expect(new NodeFileWriter().replaceAtomically(target, "new", { mode: 0o640, expected: read.snapshot })).toEqual({ kind: "written" });
    } else new NodeSettingsFile(target).write("new");
    observed.active = false;
    expect(observed.createModes.length).toBeGreaterThan(0);
    expect(observed.createModes.every((m) => m === 0o600), `created with ${observed.createModes.map((m) => m.toString(8)).join(",")}`).toBe(true);
    expect(observed.stagingMode).toBe(0o600);
    expect(fs.statSync(target).mode & 0o777).toBe(0o640);
    expect(fs.readFileSync(target, "utf8")).toBe("new");
  });

/** A directory whose default ACL grants a named user rw and others nothing, or null where setfacl or ACLs are unavailable. */
function defaultAclDirectory(): string | null {
  if (process.platform !== "linux") return null;
  const probe = fs.mkdtempSync(join(tmpdir(), "openrig-acl-"));
  try {
    execFileSync("setfacl", ["-d", "-m", "u:nobody:rw,g::r,o::-", probe], { stdio: "ignore" });
    return probe;
  } catch {
    fs.rmSync(probe, { recursive: true, force: true });
    return null;
  }
}
const aclProbe = defaultAclDirectory();
if (aclProbe) fs.rmSync(aclProbe, { recursive: true, force: true });
const aclOf = (file: string) => execFileSync("getfacl", ["--omit-header", "--absolute-names", file], { encoding: "utf8" });

// Conditional: NOT RUN where setfacl is missing or the temp filesystem refuses a default ACL (named condition: aclProbe === null).
it.skipIf(aclProbe === null).each([["file writer"], ["settings writer"]] as const)(
  "%s gives a new file in a default-ACL directory exactly the mode and ACL a plain write gives (a)", (kind) => {
    const made = defaultAclDirectory();
    if (made === null) throw new Error("setfacl worked for the probe but not for this row");
    dir = made;
    const plain = join(dir, `plain-${kind.replace(" ", "-")}`);
    const target = join(dir, `atomic-${kind.replace(" ", "-")}`);
    fs.writeFileSync(plain, "content");
    if (kind === "file writer") expect(new NodeFileWriter().createExclusively(target, "content")).toEqual({ kind: "created" });
    else new NodeSettingsFile(target).write("content");
    expect(fs.statSync(target).mode & 0o777).toBe(fs.statSync(plain).mode & 0o777);
    expect(aclOf(target)).toBe(aclOf(plain));
    expect(aclOf(plain)).toMatch(/^other::---$/m);
  });

it("no atomic writer reads the umask (d)", () => {
  const repo = resolve(import.meta.dirname, "../../..");
  const writers = ["packages/cli/src/atomic-text-write.ts", "packages/daemon/src/adapters/node-settings-file.ts", "packages/daemon/src/adapters/node-file-io.ts"];
  for (const file of writers) {
    const source = fs.readFileSync(join(repo, file), "utf8");
    expect(source, `${file} is the writer this census means`).toMatch(/fchmodSync/);
    expect(source, file).not.toMatch(/\bumask\s*\(/);
  }
});
