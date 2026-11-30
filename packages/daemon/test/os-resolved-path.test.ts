import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as surface from "../src/os-resolved-path-surface.js";
import * as adapter from "../src/adapters/os-resolved-path.js";
import { osResolvedPath, pathLocations, UnresolvablePathError } from "../src/adapters/os-resolved-path.js";
import { nodeInstancePrivacy } from "../src/adapters/instance-privacy-fs.js";

// A private tree per test, resolved once, so expected values are physical paths.
let scratch: string;
beforeEach(() => { scratch = mkdtempSync(join(tmpdir(), "os-resolved-path-")); });
afterEach(() => {
  try { chmodSync(join(scratch, "sealed"), 0o700); } catch { /* only the EACCES case makes it */ }
  rmSync(scratch, { recursive: true, force: true });
});
function freshRoot(): string {
  return realpathSync.native(scratch);
}

/** root/target/nested and root/links/jump -> root/target/nested: `links/jump/..` is root/target to the OS and
 * root/links to a lexical reading. */
function jumpTree() {
  const root = freshRoot();
  const target = join(root, "target");
  const links = join(root, "links");
  mkdirSync(join(target, "nested"), { recursive: true });
  mkdirSync(links);
  symlinkSync(join(target, "nested"), join(links, "jump"));
  return { root, target, links, spelled: `${links}/jump/..` };
}

function unresolvable(path: string): UnresolvablePathError {
  try {
    osResolvedPath(path);
  } catch (error) {
    if (error instanceof UnresolvablePathError) return error;
    throw error;
  }
  throw new Error(`${path} resolved; expected UnresolvablePathError`);
}

describe("osResolvedPath resolves a configured path in the order the OS walks it (workspaces-ijg2)", () => {
  it("follows the link before going up: link/.. is the link target's parent, not the link's folder", () => {
    const { target, links, spelled } = jumpTree();
    expect(osResolvedPath(spelled)).toBe(target);
    expect(osResolvedPath(spelled)).not.toBe(links);
  });

  it("appends only the components that do not exist yet, after the resolved prefix", () => {
    const { target, spelled } = jumpTree();
    expect(osResolvedPath(`${spelled}/missing/child`)).toBe(join(target, "missing", "child"));
  });

  it("takes a relative path against the working directory without collapsing its dot-dot", () => {
    const { target, links } = jumpTree();
    expect(osResolvedPath(`${relative(process.cwd(), links)}/jump/..`)).toBe(target);
  });

  it("fails closed on a dangling symlink rather than treating it as a folder still to be made", () => {
    const root = freshRoot();
    symlinkSync(join(root, "gone"), join(root, "dangling"));
    const error = unresolvable(join(root, "dangling", "child"));
    expect(error.reason).toBe("dangling-symlink");
    expect(error.path).toBe(join(root, "dangling", "child"));
    expect(error.message).toContain(join(root, "dangling", "child"));
  });

  // build-impl4's probe (2026-11-30): <d>/exists/absent/../y joined to <d>/exists/y, a location stat of the raw path never reaches.
  it.each(["..", "."])("fails closed on a %s in the part that does not exist yet, naming the lexical reading", (step) => {
    const root = freshRoot();
    mkdirSync(join(root, "exists", "y"), { recursive: true });
    const raw = `${root}/exists/absent/${step}/y`;
    const error = unresolvable(raw);
    expect(error.reason).toBe("dotdot-in-absent-tail");
    expect(error.path).toBe(raw);
    expect(error.message).toContain(raw);
    expect(error.message).toContain(resolve(raw));
  });

  it("fails closed on a symlink loop (ELOOP), naming the error", () => {
    const root = freshRoot();
    symlinkSync(join(root, "b"), join(root, "a"));
    symlinkSync(join(root, "a"), join(root, "b"));
    const error = unresolvable(join(root, "a", "child"));
    expect(error.reason).toBe("error");
    expect((error.cause as NodeJS.ErrnoException).code).toBe("ELOOP");
    // The loop as the last component: the resolver's own ELOOP, not a walk up to the link that reads it as dangling.
    const last = unresolvable(join(root, "a"));
    expect(last.reason).toBe("error");
    expect((last.cause as NodeJS.ErrnoException).code).toBe("ELOOP");
  });

  // Skipped as root only: root searches a 0000 folder, so no EACCES arises. NOT RUN under uid 0.
  it.skipIf(process.getuid?.() === 0)("fails closed on a folder it may not search (EACCES)", () => {
    const root = freshRoot();
    mkdirSync(join(root, "sealed", "inner"), { recursive: true });
    chmodSync(join(root, "sealed"), 0o000);
    const error = unresolvable(join(root, "sealed", "inner", "child"));
    expect(error.reason).toBe("error");
    expect((error.cause as NodeJS.ErrnoException).code).toBe("EACCES");
  });
});

describe("pathLocations names both readings of a configured path", () => {
  it("a link/.. spelling is divergent, with the lexical and the OS location each resolved", () => {
    const { target, links, spelled } = jumpTree();
    expect(pathLocations(spelled)).toEqual({ lexical: links, osResolved: target, divergent: true });
  });

  it("a plain symlink with no dot-dot after it is not divergent", () => {
    const { target, links } = jumpTree();
    expect(pathLocations(join(links, "jump"))).toEqual({ lexical: join(target, "nested"), osResolved: join(target, "nested"), divergent: false });
  });

  it("an ordinary folder resolves to itself", () => {
    const root = freshRoot();
    expect(pathLocations(join(root, "plain", "child"))).toEqual({ lexical: join(root, "plain", "child"), osResolved: join(root, "plain", "child"), divergent: false });
  });
});

describe("the @openrig/daemon/os-resolved-path surface", () => {
  it("exports exactly the resolver, the locations reader and the error, each the defining module's own value", () => {
    expect(Object.keys(surface).sort()).toEqual(["UnresolvablePathError", "osResolvedPath", "pathLocations"]);
    for (const name of ["UnresolvablePathError", "osResolvedPath", "pathLocations"] as const) expect(surface[name], name).toBe(adapter[name]);
  });
});

describe("the instance privacy port resolves through the shared resolver", () => {
  it("gives the OS location of a link/.. root", () => {
    const { target, spelled } = jumpTree();
    expect(nodeInstancePrivacy({ userHome: target }).realPath(spelled)).toBe(target);
  });

  it("falls back to the lexical reading for a path the OS cannot open either (a dangling link)", () => {
    // The dangling link sits under a symlinked folder, so a walk past it would answer with the physical prefix.
    const root = freshRoot();
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "alias"));
    symlinkSync(join(root, "gone"), join(root, "real", "dangling"));
    const named = join(root, "alias", "dangling", "child");
    expect(nodeInstancePrivacy({ userHome: root }).realPath(named)).toBe(resolve(named));
  });
});
