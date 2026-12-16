import { afterEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ts from "typescript";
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

const repo = resolve(import.meta.dirname, "../../..");
const SOURCE_FILE = /\.(?:[cm]?[jt]s|tsx)$/;

/** Every source file under packages/<pkg>/src (no dist, no node_modules), repo-relative. */
function packageSourceFiles(): string[] {
  const found: string[] = [];
  const walk = (rel: string): void => {
    for (const entry of fs.readdirSync(join(repo, rel), { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory() && entry.name !== "node_modules" && entry.name !== "dist") walk(child);
      else if (entry.isFile() && SOURCE_FILE.test(entry.name) && !entry.name.endsWith(".d.ts")) found.push(child);
    }
  };
  for (const pkg of fs.readdirSync(join(repo, "packages"), { withFileTypes: true })) {
    if (pkg.isDirectory() && fs.existsSync(join(repo, "packages", pkg.name, "src"))) walk(`packages/${pkg.name}/src`);
  }
  return found;
}

/** The umask references in one source text, by role: setting calls (`umask(arg)`, `x.umask(arg)`, `x["umask"](arg)`) go to `sets`;
 *  argument-less calls AND any non-setting `umask` reference (property access, element access, or destructured binding such as
 *  `const { umask: readMask } = process`) go to `reads` (workspaces-39r49 L484, oi4t.9 D4). Comments and strings are ignored. */
function umaskCalls(fileName: string, text: string): { reads: number[]; sets: number[] } {
  const reads: Set<number> = new Set();
  const sets: Set<number> = new Set();
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const lineOf = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const isUmaskAccess = (expr: ts.Expression): boolean =>
    (ts.isIdentifier(expr) && expr.text === "umask")
    || (ts.isPropertyAccessExpression(expr) && expr.name.text === "umask")
    || (ts.isElementAccessExpression(expr) && ts.isStringLiteralLike(expr.argumentExpression) && expr.argumentExpression.text === "umask");
  const isSettingCallee = (node: ts.Node): boolean =>
    ts.isCallExpression(node.parent) && node.parent.expression === node && node.parent.arguments.length > 0;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isUmaskAccess(node.expression)) {
      (node.arguments.length === 0 ? reads : sets).add(lineOf(node));
    } else if (
      (ts.isPropertyAccessExpression(node) && node.name.text === "umask" && !isSettingCallee(node))
      || (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === "umask" && !isSettingCallee(node))
    ) {
      reads.add(lineOf(node));
    } else if (ts.isBindingElement(node)) {
      const boundName = node.propertyName
        ? (ts.isIdentifier(node.propertyName) ? node.propertyName.text
          : ts.isStringLiteralLike(node.propertyName) ? node.propertyName.text
          : ts.isComputedPropertyName(node.propertyName) && ts.isStringLiteralLike(node.propertyName.expression) ? node.propertyName.expression.text
          : null)
        : (ts.isIdentifier(node.name) ? node.name.text : null);
      if (boundName === "umask") reads.add(lineOf(node));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { reads: [...reads].sort((a, b) => a - b), sets: [...sets].sort((a, b) => a - b) };
}

it("the umask census sees every form of an argument-less umask() call, and nothing else (positive control for (d))", () => {
  const planted = [
    "fs.writeFileSync(p, d, { mode: 0o666 & ~process.umask() });",
    "const { umask } = process; const m = umask();",
    'const n = process["umask"]();',
    "process.umask(0o077); // umask() in a comment",
    'const s = "process.umask()";',
  ].join("\n");
  expect(umaskCalls("planted.ts", planted)).toEqual({ reads: [1, 2, 3], sets: [4] });
});

// workspaces-39r49 (L484, oi4t.9 D4): aliased destructuring and detached property reads of process.umask cannot bypass the census.
it("the umask census flags aliased destructuring and detached property references to umask (D4)", () => {
  const planted = [
    "const { umask: readMask } = process; readMask();",
    'const { ["umask"]: bracketRead } = process; bracketRead();',
    "const fn = process.umask; fn();",
    'const fn2 = process["umask"]; fn2();',
    "process.umask(0o077);",
  ].join("\n");
  expect(umaskCalls("aliased.ts", planted)).toEqual({ reads: [1, 2, 3, 4], sets: [5] });
});

it("no packages/*/src file reads the umask; the atomic writers pin modes on the descriptor instead (d)", () => {
  const files = packageSourceFiles();
  const reads: string[] = [];
  const sets: string[] = [];
  for (const file of files) {
    const calls = umaskCalls(file, fs.readFileSync(join(repo, file), "utf8"));
    reads.push(...calls.reads.map((line) => `${file}:${String(line)}`));
    sets.push(...calls.sets.map((line) => `${file}:${String(line)}`));
  }
  console.info(`umask census: ${String(files.length)} packages/*/src files, ${String(reads.length)} argument-less calls, ${String(sets.length)} setting calls`);
  expect(files.length, "the census population").toBeGreaterThan(1000);
  expect(reads, "an argument-less umask() reads a process-wide value another thread may have set").toEqual([]);
  // The one known setting call: set-and-restore around the synchronous VACUUM. Seen here, so the census reads that file.
  expect(sets.every((at) => at.startsWith("packages/daemon/src/adapters/sqlite-migration-backup.ts:")), sets.join(", ")).toBe(true);
  expect(sets.length, sets.join(", ")).toBe(2);
  for (const file of ["packages/cli/src/atomic-text-write.ts", "packages/daemon/src/adapters/node-settings-file.ts", "packages/daemon/src/adapters/node-file-io.ts"]) {
    expect(fs.readFileSync(join(repo, file), "utf8"), `${file} pins its modes with fchmodSync`).toMatch(/fchmodSync/);
  }
});
