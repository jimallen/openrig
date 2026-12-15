// workspaces-g0ec: a db path or a private root spelled with a symlink followed by `..` names two folders. The OS walks the
// link first and then goes up from its target; path.resolve and path.join collapse the `..` first. securePrivateDb took
// dirname(resolve(dbPath)), so it secured a lexical decoy and left the real database 0644 (verify-sec, r1xu N1). The walk under
// a private root joined each child onto the spelling, so it reached the decoy's siblings, not the root's own files. Every
// chmod here goes to a recorder: the real filesystem is read, nothing is changed.
import { mkdirSync, mkdtempSync, realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureOpenRigInstance, instanceHomeConflict, prepareInstanceHome } from "../src/domain/instance-initialization.js";
import { nodeInitializationFs } from "../src/adapters/node-initialization-fs.js";
import { nodeInstancePrivacy } from "../src/adapters/instance-privacy-fs.js";
import { dbOutsideHome, securePrivateDb, securePrivateRoot, type InstancePrivacyPort } from "../src/domain/instance-privacy.js";

let scratch: string;
// The scratch folder's own path holds no symlink on the hosts this runs on; it is checked, so the expected paths below are exact.
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "instance-privacy-spelling-"));
  if (realpathSync.native(scratch) !== scratch) throw new Error(`the scratch folder ${scratch} is reached through a symlink`);
});
afterEach(() => { rmSync(scratch, { recursive: true, force: true }); });

function recordingPort(): { port: InstancePrivacyPort; chmods: { path: string; mode: number }[] } {
  const chmods: { path: string; mode: number }[] = [];
  const port = { ...nodeInstancePrivacy({ userHome: join(scratch, "user-home") }), chmod: (path: string, mode: number) => { chmods.push({ path, mode }); } };
  return { port, chmods };
}

const under = (path: string, folder: string) => path === folder || path.startsWith(`${folder}${sep}`);

/** scratch/actual/nested and scratch/links/jump -> scratch/actual/nested: `links/jump/..` is actual to the OS, links lexically. */
function splitFolder(): { spelled: string; lexical: string; physical: string } {
  const physical = join(scratch, "actual");
  const lexical = join(scratch, "links");
  mkdirSync(join(physical, "nested"), { recursive: true });
  mkdirSync(lexical);
  symlinkSync(join(physical, "nested"), join(lexical, "jump"));
  return { spelled: `${lexical}/jump/..`, lexical, physical };
}

function writeWithMode(path: string, fileMode: number): string {
  writeFileSync(path, "x");
  chmodSync(path, fileMode);
  return path;
}

describe("a db path or private root spelled link/.. is secured where the OS opens it (workspaces-g0ec)", () => {
  it("the shared home preflight rejects divergent paths and accepts an ordinary alias", () => {
    const { spelled, lexical, physical } = splitFolder();
    const { port } = recordingPort();
    const conflict = instanceHomeConflict(spelled, port);
    expect(conflict).toMatchObject({ path: spelled, expected: "instance-home", actual: "other" });
    expect(conflict?.reason).toContain(lexical);
    expect(conflict?.reason).toContain(physical);
    expect(instanceHomeConflict(physical, port)).toBeNull();
    symlinkSync(physical, join(scratch, "ordinary-alias"));
    expect(instanceHomeConflict(join(scratch, "ordinary-alias"), port)).toBeNull();
  });

  it("both launcher preparation and instance initialization refuse before any write", () => {
    const { spelled, lexical, physical } = splitFolder();
    const { port, chmods } = recordingPort();
    expect(prepareInstanceHome(spelled, port)?.reason).toContain(physical);
    const result = ensureOpenRigInstance({ home: spelled, fs: nodeInitializationFs(), privacy: port });
    expect(result).toMatchObject({ ok: false, createdPaths: [] });
    expect(result.conflicts[0]?.reason).toContain(lexical);
    expect(chmods).toEqual([]);
    expect(readdirSync(lexical)).toEqual(["jump"]);
    expect(readdirSync(physical)).toEqual(["nested"]);
  });

  it("securePrivateDb secures the real database the OS opens, and changes nothing in the lexical decoy folder", () => {
    const { spelled, lexical, physical } = splitFolder();
    const real = writeWithMode(join(physical, "openrig.sqlite"), 0o644);
    writeWithMode(join(lexical, "openrig.sqlite"), 0o644);
    const { port, chmods } = recordingPort();
    securePrivateDb(`${spelled}/openrig.sqlite`, port);
    expect(chmods).toContainEqual({ path: real, mode: 0o600 });
    expect(chmods.filter((call) => under(call.path, lexical))).toEqual([]);
    expect(chmods.every((call) => under(call.path, physical))).toBe(true);
  });

  it("securePrivateDb names the folder it judged as the OS-resolved one", () => {
    const { spelled, physical } = splitFolder();
    writeWithMode(join(physical, "openrig.sqlite"), 0o644);
    const { port } = recordingPort();
    expect(securePrivateDb(`${spelled}/openrig.sqlite`, port).dir).toBe(physical);
  });

  it("securePrivateRoot walks the root the OS opens, never the lexical folder's entries", () => {
    const { spelled, lexical, physical } = splitFolder();
    const real = writeWithMode(join(physical, "t.log"), 0o644);
    const decoy = writeWithMode(join(lexical, "t.log"), 0o644);
    const { port, chmods } = recordingPort();
    expect(securePrivateRoot(spelled, port).status).toBe("secured");
    expect(chmods).toContainEqual({ path: real, mode: 0o600 });
    expect(chmods.filter((call) => under(call.path, lexical))).toEqual([]);
    expect(chmods.map((call) => call.path)).not.toContain(decoy);
  });

  it("a db folder the OS cannot reach as spelled (a dangling link on the way) changes nothing and says so", () => {
    symlinkSync(join(scratch, "gone"), join(scratch, "dangling"));
    const { port, chmods } = recordingPort();
    const result = securePrivateDb(join(scratch, "dangling", "db", "openrig.sqlite"), port);
    expect(result.folder).toBe("unresolvable");
    expect(chmods).toEqual([]);
  });

  // verify-sec2's vrca flag (instance-privacy-fs.ts:29, the lexical fallback when the resolver fails): a private root the
  // resolver cannot resolve is one the OS cannot open as spelled, so nothing is changed. Since ijg2 F1 it is refused outright.
  it.each([
    ["a dangling link on the way", (root: string) => { symlinkSync(join(root, "gone"), join(root, "dangling")); return join(root, "dangling", "t"); }],
    ["a `..` in the missing tail", (root: string) => { mkdirSync(join(root, "t")); return `${root}/absent/../t`; }],
    ["a symlink loop", (root: string) => { symlinkSync(join(root, "loop"), join(root, "loop")); return join(root, "loop", "t"); }],
  ])("a private root the OS cannot reach as spelled (%s) is refused and changes nothing", (_label, make) => {
    writeWithMode(join(scratch, "bystander.log"), 0o644);
    const root = make(scratch);
    const { port, chmods } = recordingPort();
    expect(securePrivateRoot(root, port).status).toBe("refused");
    expect(chmods).toEqual([]);
  });

  // A root, or a db folder, that is itself a symlink is left unfollowed, exactly as before: only a link earlier in the path is
  // resolved, as the OS resolves it.
  it("a private root that is itself a symlink is not followed: missing, and its target keeps its mode", () => {
    mkdirSync(join(scratch, "target"));
    writeWithMode(join(scratch, "target", "t.log"), 0o644);
    symlinkSync(join(scratch, "target"), join(scratch, "alias"));
    const { port, chmods } = recordingPort();
    expect(securePrivateRoot(join(scratch, "alias"), port).status).toBe("missing");
    expect(chmods).toEqual([]);
  });

  it("a db folder that is itself a symlink is not followed: missing, and nothing is changed", () => {
    mkdirSync(join(scratch, "target"));
    writeWithMode(join(scratch, "target", "openrig.sqlite"), 0o644);
    symlinkSync(join(scratch, "target"), join(scratch, "alias"));
    const { port, chmods } = recordingPort();
    expect(securePrivateDb(join(scratch, "alias", "openrig.sqlite"), port)).toMatchObject({ status: "missing", folder: "missing" });
    expect(chmods).toEqual([]);
  });

  it("dbOutsideHome judges where the OS opens the db and the home, and counts an unknowable location as outside", () => {
    const home = join(scratch, "home");
    mkdirSync(join(scratch, "ext", "nested"), { recursive: true });
    mkdirSync(home);
    symlinkSync(join(scratch, "ext", "nested"), join(home, "out"));
    symlinkSync(join(scratch, "gone"), join(home, "dangling"));
    const { port } = recordingPort();
    expect(dbOutsideHome(join(home, "openrig.sqlite"), home, port)).toBe(false);
    expect(dbOutsideHome(join(home, "db", "openrig.sqlite"), home, port)).toBe(false);
    expect(dbOutsideHome(`${home}/out/../openrig.sqlite`, home, port)).toBe(true);
    expect(dbOutsideHome(join(home, "dangling", "openrig.sqlite"), home, port)).toBe(true);
    expect(dbOutsideHome(join(scratch, "elsewhere", "openrig.sqlite"), home, port)).toBe(true);
  });

  it("control: a plain folder is secured as before", () => {
    const dir = join(scratch, "db");
    mkdirSync(dir);
    chmodSync(dir, 0o775);
    const db = writeWithMode(join(dir, "openrig.sqlite"), 0o644);
    const { port, chmods } = recordingPort();
    expect(securePrivateDb(db, port)).toMatchObject({ status: "secured", folder: "secured" });
    expect(chmods).toEqual([{ path: db, mode: 0o600 }, { path: dir, mode: 0o700 }]);
  });
});
