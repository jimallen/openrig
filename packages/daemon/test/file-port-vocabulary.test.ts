// workspaces-iqdj (nzmp F003 / HEX-002): the credential-file and seat-folder ports answer in the rule's own words, and the node adapters
// are the one place node's errno codes are read. Domain rows use fakes that know nothing of errno; adapter rows pin the mapping, and that
// an error the adapter does not recognise refuses (unreadable) and is never taken for absent.
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CODEX_CONFIG_POLICY, readCredentialFileWith, seatCredentialLinkPolicy, TERMINAL_TOKEN_POLICY,
  type CredentialFileOps, type NameAt, type NoFollowOpen, type RealPath,
} from "../src/domain/credential-file.js";
import { getSeatCwdFault, type PathKind, type PathKinds } from "../src/domain/cwd-resolution.js";
import { projectRigWorkspaceRecreatable } from "../src/domain/project-rig.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { credentialFileOpsFrom, noFollowOpenFailure, type NodeFsLike } from "../src/adapters/node-credential-file-ops.js";
import { nodeCwdFs, pathKindOfFailure } from "../src/adapters/node-cwd-fs.js";

const unused = (): never => { throw new Error("unused"); };

/** CredentialFileOps whose open, name and realpath answers are given; nothing is ever read. */
function credentialOps(over: { open?: NoFollowOpen; nameAt?: NameAt; realpath?: (path: string) => RealPath }): CredentialFileOps {
  return {
    openNoFollow: () => over.open ?? unused(),
    fstat: unused, read: unused, fchmod: unused, close: () => undefined,
    nameAt: () => over.nameAt ?? unused(),
    realpath: over.realpath ?? unused,
    currentUid: () => 1,
  };
}

describe("credential rule: refusals from the port's own words", () => {
  it.each([["absent", "missing"], ["symlink", "symlink"], ["unreadable", "unreadable"]] as const)(
    "a no-follow open that answers %s refuses the file as %s", (reason, problem) => {
      const read = readCredentialFileWith(credentialOps({ open: { opened: false, reason } }), "/x/token", TERMINAL_TOKEN_POLICY);
      expect(read).toMatchObject({ ok: false, problem });
    });

  it.each([["absent", "missing"], ["unreadable", "unreadable"]] as const)(
    "a followed link whose name is %s refuses the file as %s", (nameAt, problem) => {
      const read = readCredentialFileWith(credentialOps({ nameAt }), "/x/config.toml", CODEX_CONFIG_POLICY);
      expect(read).toMatchObject({ ok: false, problem });
    });

  it.each([["absent", "missing"], ["unreadable", "unreadable"]] as const)(
    "a followed link that does not resolve (%s) refuses the file as %s", (reason, problem) => {
      const read = readCredentialFileWith(credentialOps({ nameAt: "link", realpath: () => ({ resolved: false, reason }) }), "/x/config.toml", CODEX_CONFIG_POLICY);
      expect(read).toMatchObject({ ok: false, problem });
    });

  it("a seat credential link whose shared file does not resolve is an unexpected link target, never missing", () => {
    const policy = seatCredentialLinkPolicy("pi-auth", "/shared/auth.json");
    const ops = credentialOps({ nameAt: "link", realpath: (p) => (p === "/seat/auth.json" ? { resolved: true, path: "/shared/auth.json" } : { resolved: false, reason: "absent" }) });
    expect(readCredentialFileWith(ops, "/seat/auth.json", policy)).toMatchObject({ ok: false, problem: "unexpected_link_target" });
  });
});

describe("credential adapter: node's errors in the rule's words", () => {
  const coded = (code: string) => Object.assign(new Error(code), { code });
  const throwing = (err: unknown) => (): never => { throw err; };
  function nodeFsThrowing(err: unknown): NodeFsLike {
    return {
      constants: { O_RDONLY: 0, O_NOFOLLOW: 0, O_NONBLOCK: 0 },
      openSync: throwing(err), fstatSync: throwing(err), readSync: throwing(err), fchmodSync: throwing(err), closeSync: throwing(err),
      lstatSync: throwing(err), realpathSync: throwing(err),
    };
  }

  it.each([["ENOENT", "absent"], ["ELOOP", "symlink"], ["EMLINK", "symlink"], ["EACCES", "unreadable"], ["EIO", "unreadable"]])(
    "a no-follow open failing with %s is %s", (code, reason) => {
      expect(noFollowOpenFailure(coded(code))).toBe(reason);
      expect(credentialFileOpsFrom(nodeFsThrowing(coded(code)), () => 1).openNoFollow("/x")).toEqual({ opened: false, reason });
    });

  it("an error with no code, or one that is not an Error, is unreadable everywhere, never absent", () => {
    for (const err of [new Error("no such file"), "ENOENT", null, { code: 2 }]) {
      const ops = credentialFileOpsFrom(nodeFsThrowing(err), () => 1);
      expect(ops.openNoFollow("/x")).toEqual({ opened: false, reason: "unreadable" });
      expect(ops.nameAt("/x")).toBe("unreadable");
      expect(ops.realpath("/x")).toEqual({ resolved: false, reason: "unreadable" });
    }
  });

  it("ENOENT is absent for the name and the real path", () => {
    const ops = credentialFileOpsFrom(nodeFsThrowing(coded("ENOENT")), () => 1);
    expect(ops.nameAt("/x")).toBe("absent");
    expect(ops.realpath("/x")).toEqual({ resolved: false, reason: "absent" });
  });
});

/** Path looks given per path; any other path is absent. */
function kinds(follow: Record<string, PathKind>, entry: Record<string, PathKind>): PathKinds {
  return {
    kindFollowingLinks: (p) => follow[p] ?? { kind: "absent" },
    kindOfEntry: (p) => entry[p] ?? { kind: "absent" },
  };
}

describe("seat folder rule: faults from the port's own words", () => {
  it.each<[string, PathKind, PathKind, ReturnType<typeof getSeatCwdFault>]>([
    ["a folder", { kind: "directory" }, { kind: "directory" }, null],
    ["a file", { kind: "other" }, { kind: "other" }, { kind: "not_directory", what: "is not a directory" }],
    ["nothing", { kind: "absent" }, { kind: "absent" }, { kind: "missing" }],
    ["a dangling link", { kind: "absent" }, { kind: "link" }, { kind: "not_directory", what: "is a symbolic link whose target does not exist" }],
    ["a path under a file", { kind: "parent_not_directory" }, { kind: "parent_not_directory" }, { kind: "not_directory", what: "has a parent that is not a directory" }],
    ["a folder it cannot look at", { kind: "unreadable", reason: "EACCES" }, { kind: "absent" }, { kind: "not_accessible", what: "is not accessible (EACCES)" }],
  ])("%s", (_what, follow, entry, fault) => {
    expect(getSeatCwdFault("/s/x", kinds({ "/s/x": follow }, { "/s/x": entry }))).toEqual(fault);
  });
});

describe("project rig: a missing seat workspace is recreated only where nothing is", () => {
  const project = "/home/u/proj";
  const seat = "/home/u/proj/.workspaces/dev-impl";
  const workspaces = "/home/u/proj/.workspaces";
  const recreatable = (follow: Record<string, PathKind>, entry: Record<string, PathKind>) =>
    projectRigWorkspaceRecreatable("proj", mintLogicalId("dev.impl"), seat, kinds({ [project]: { kind: "directory" }, ...follow }, entry));

  it("absent seat folder, .workspaces a folder or not there yet: recreatable", () => {
    expect(recreatable({}, { [workspaces]: { kind: "directory" } })).toBe(project);
    expect(recreatable({}, {})).toBe(project);
  });
  it.each<[string, PathKind]>([["a link", { kind: "link" }], ["unreadable", { kind: "unreadable", reason: "EACCES" }], ["under a file", { kind: "parent_not_directory" }]])(
    ".workspaces %s: not recreatable", (_what, at) => { expect(recreatable({}, { [workspaces]: at })).toBeNull(); });
  it.each<[string, PathKind]>([["a folder", { kind: "directory" }], ["a link", { kind: "link" }], ["unreadable", { kind: "unreadable", reason: "EIO" }], ["under a file", { kind: "parent_not_directory" }]])(
    "the seat path %s: not recreatable", (_what, at) => { expect(recreatable({}, { [seat]: at })).toBeNull(); });
  it.each<[string, PathKind]>([["missing", { kind: "absent" }], ["a file", { kind: "other" }], ["unreadable", { kind: "unreadable", reason: "EACCES" }]])(
    "the project folder %s: not recreatable", (_what, at) => { expect(recreatable({ [project]: at }, {})).toBeNull(); });
});

describe("seat folder adapter: node's errors in the rule's words", () => {
  let tmp: string;
  beforeEach(() => { tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "iqdj-cwd-")); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it("real paths: folder, file, nothing, a dangling link, a path under a file", () => {
    const file = nodePath.join(tmp, "f");
    fs.writeFileSync(file, "x");
    const dangling = nodePath.join(tmp, "l");
    fs.symlinkSync(nodePath.join(tmp, "gone"), dangling);
    expect(nodeCwdFs.kindFollowingLinks(tmp)).toEqual({ kind: "directory" });
    expect(nodeCwdFs.kindFollowingLinks(file)).toEqual({ kind: "other" });
    expect(nodeCwdFs.kindFollowingLinks(nodePath.join(tmp, "none"))).toEqual({ kind: "absent" });
    expect(nodeCwdFs.kindFollowingLinks(dangling)).toEqual({ kind: "absent" });
    expect(nodeCwdFs.kindOfEntry(dangling)).toEqual({ kind: "link" });
    expect(nodeCwdFs.kindOfEntry(tmp)).toEqual({ kind: "directory" });
    expect(nodeCwdFs.kindOfEntry(file)).toEqual({ kind: "other" });
    expect(nodeCwdFs.kindFollowingLinks(nodePath.join(file, "seat"))).toEqual({ kind: "parent_not_directory" });
    expect(nodeCwdFs.kindOfEntry(nodePath.join(file, "seat"))).toEqual({ kind: "parent_not_directory" });
  });

  it("an unrecognised failure is unreadable with node's code, or its message when there is none; never absent", () => {
    expect(pathKindOfFailure(Object.assign(new Error("denied"), { code: "EACCES" }))).toEqual({ kind: "unreadable", reason: "EACCES" });
    expect(pathKindOfFailure(new Error("no such file"))).toEqual({ kind: "unreadable", reason: "no such file" });
    expect(pathKindOfFailure("ENOENT")).toEqual({ kind: "unreadable", reason: "ENOENT" });
  });
});
