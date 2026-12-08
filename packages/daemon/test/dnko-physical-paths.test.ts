import { nodeMkdirRecursive } from "../src/adapters/node-codex-files.js";
import { osRealPath } from "../src/adapters/os-real-path.js";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prepareCodexTeamWorkspace } from "../src/domain/provider/codex/codex-team-workspace.js";
import { commandBinarySha256 } from "../src/domain/provider/codex/codex-mcp-servers.js";
import { catalogRootVerdict, inspectSkillDirectory } from "../src/domain/skill/skill-catalog.js";
import { nodePathJudgeIo, pathJudgeTempRoots } from "../src/adapters/node-path-judge-io.js";
import { makeOwnedTemp, removeOwnedTemp } from "../src/adapters/owned-temp.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";

const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

describe("dnko: path judgement follows the path the OS acts on", () => {
  it("retains ordinary safe workspace, file and owned-removal paths", () => {
    const root = mkdtempSync(join(tmpdir(), "dnko-control-"));
    const owned = makeOwnedTemp(join(root, "owned-"));
    try {
      const home = join(root, "home"), project = join(home, "project"), file = join(root, "server");
      mkdirSync(project, { recursive: true }); writeFileSync(file, "control");
      expect(prepareCodexTeamWorkspace("invalid", project, root, home, osRealPath, nodeMkdirRecursive)).toEqual([project]);
      expect(commandBinarySha256(file, nodePathJudgeIo(null))).toBe(hash(file));
      const child = join(owned, "child"); mkdirSync(child);
      const removed: string[] = [];
      removeOwnedTemp(child, { remove: p => removed.push(p) });
      expect(removed).toEqual([child]);
    } finally { removeOwnedTemp(owned); rmSync(root, { recursive: true, force: true }); }
  });

  it("does not grant home through link followed by dot-dot", () => {
    const root = mkdtempSync(join(tmpdir(), "dnko-grant-"));
    try {
      const home = join(root, "home"), safe = join(root, "safe");
      mkdirSync(join(home, "child"), { recursive: true }); mkdirSync(safe);
      symlinkSync(join(home, "child"), join(safe, "link"));
      const requested = `${safe}/link/..`;
      expect(realpathSync.native(requested)).toBe(realpathSync.native(home));
      // This function returns candidate grant arguments; it does not launch Codex.
      expect(prepareCodexTeamWorkspace("invalid", requested, root, home, osRealPath, nodeMkdirRecursive)).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("grants the folder it judged, not the spelling it was given", () => {
    const root = mkdtempSync(join(tmpdir(), "dnko-grant-spelling-"));
    try {
      const home = join(root, "home"), safe = join(root, "safe"), outside = join(root, "outside");
      mkdirSync(home); mkdirSync(safe); mkdirSync(join(outside, "child"), { recursive: true });
      symlinkSync(join(outside, "child"), join(safe, "link"));
      const requested = `${safe}/link/..`;
      expect(realpathSync.native(requested)).toBe(realpathSync.native(outside));
      // Candidate --add-dir arguments only; Codex is not launched.
      expect(prepareCodexTeamWorkspace("invalid", requested, root, home, osRealPath, nodeMkdirRecursive)).toEqual([realpathSync.native(outside)]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("judges against the home the OS opens when home itself is spelled through link/..", () => {
    const root = mkdtempSync(join(tmpdir(), "dnko-home-spelling-"));
    try {
      const home = join(root, "home"), safe = join(root, "safe");
      mkdirSync(join(home, "child", "project"), { recursive: true }); mkdirSync(safe);
      symlinkSync(join(home, "child"), join(safe, "link"));
      const homeSpelling = `${safe}/link/..`;
      expect(realpathSync.native(homeSpelling)).toBe(realpathSync.native(home));
      // The real home is not granted, however home was spelled; a project inside it still is. Candidate arguments only.
      expect(prepareCodexTeamWorkspace("invalid", home, root, homeSpelling, osRealPath, nodeMkdirRecursive)).toEqual([]);
      expect(prepareCodexTeamWorkspace("invalid", join(home, "child", "project"), root, homeSpelling, osRealPath, nodeMkdirRecursive)).toEqual([realpathSync.native(join(home, "child", "project"))]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("makes an owned temp folder where the OS put it when the prefix is spelled through link/..", () => {
    const root = mkdtempSync(join(tmpdir(), "dnko-owned-prefix-"));
    try {
      const lexical = join(root, "lexical"), physical = join(root, "physical");
      mkdirSync(lexical); mkdirSync(join(physical, "child"), { recursive: true });
      symlinkSync(join(physical, "child"), join(lexical, "link"));
      const owned = makeOwnedTemp(`${lexical}/link/../owned-`);
      const made = realpathSync.native(owned);
      expect(made.startsWith(`${realpathSync.native(physical)}/owned-`)).toBe(true);
      // Removed by the same spelling: this process made it, so the removal port is called on that folder.
      const removed: string[] = [];
      removeOwnedTemp(owned, { remove: p => removed.push(p) });
      expect(removed.map(p => realpathSync.native(p))).toEqual([made]);
    } finally { rmSync(root, { recursive: true, force: true }); } // the watched removal above already released the record
  });

  it("pins the executable bytes the OS would use, without executing it", () => {
    const root = mkdtempSync(join(tmpdir(), "dnko-mcp-"));
    try {
      const lexical = join(root, "lexical"), physical = join(root, "physical");
      mkdirSync(join(physical, "child"), { recursive: true }); mkdirSync(lexical);
      symlinkSync(join(physical, "child"), join(lexical, "link"));
      writeFileSync(join(lexical, "server"), "lexical program");
      writeFileSync(join(physical, "server"), "physical program");
      const command = `${lexical}/link/../server`;
      expect(realpathSync.native(command)).toBe(join(physical, "server"));
      expect(commandBinarySha256(command, nodePathJudgeIo(null))).toBe(hash(join(physical, "server")));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("does not classify an outside catalog as inside home", () => {
    const root = mkdtempSync(join(tmpdir(), "dnko-catalog-"));
    try {
      const home = join(root, "home"), safe = join(home, "safe"), outside = join(root, "outside");
      mkdirSync(safe, { recursive: true }); mkdirSync(join(outside, "child"), { recursive: true });
      symlinkSync(join(outside, "child"), join(safe, "link"));
      const requested = `${safe}/link/..`;
      expect(realpathSync.native(requested)).toBe(outside);
      // Verdict only: no catalog read, git invocation, or repository mutation.
      const verdict = catalogRootVerdict(requested, nodePathJudgeIo(null), home);
      expect(verdict.kind).toBe("refused");
      // Refused for naming two folders, with both named; not for some other reason the fixture under /tmp would also give.
      expect(verdict.kind === "refused" ? verdict.why : "").toContain(`${outside} as the operating system opens it, and ${safe} once`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("still answers absent, with node's ENOENT, for a catalog root that is a dangling link", () => {
    const root = mkdtempSync(join(tmpdir(), "dnko-dangling-"));
    try {
      const requested = join(root, "catalog");
      symlinkSync(join(root, "gone"), requested);
      expect(() => nodePathJudgeIo(null).realpath(requested)).toThrow(expect.objectContaining({ code: "ENOENT" }));
      expect(catalogRootVerdict(requested, nodePathJudgeIo(null))).toEqual({ kind: "absent" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("refuses, and does not report absent, a catalog root with `..` in its missing tail (the shared resolver decides it)", () => {
    const root = mkdtempSync(join(tmpdir(), "dnko-dotdot-tail-"));
    try {
      const requested = `${join(root, "c")}/missing/../x`;
      mkdirSync(join(root, "c"));
      // node's own realpath answers ENOENT here, which a second resolver would report as an absent catalog.
      expect(() => realpathSync.native(requested)).toThrow(expect.objectContaining({ code: "ENOENT" }));
      // Verdict only: no catalog read, git invocation, or repository mutation.
      expect(catalogRootVerdict(requested, nodePathJudgeIo(null)).kind).toBe("refused");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("does not hand an escaping path to the removal port", () => {
    const root = mkdtempSync(join(tmpdir(), "dnko-delete-"));
    const owned = makeOwnedTemp(join(root, "owned-"));
    try {
      const foreign = join(root, "foreign"); mkdirSync(join(foreign, "child"), { recursive: true });
      mkdirSync(join(foreign, "victim")); mkdirSync(join(owned, "victim"));
      symlinkSync(join(foreign, "child"), join(owned, "link"));
      const requested = `${owned}/link/../victim`;
      expect(realpathSync.native(requested)).toBe(join(foreign, "victim"));
      const removed: string[] = [];
      try { removeOwnedTemp(requested, { remove: p => removed.push(p) }); } catch { /* refusal is safe */ }
      expect(removed).toEqual([]);
    } finally { removeOwnedTemp(owned); rmSync(root, { recursive: true, force: true }); }
  });

  it("gives catalog tree reads the OS-resolved root", () => {
    const root = mkdtempSync(join(tmpdir(), "dnko-catalog-tree-"));
    try {
      const lexical = join(root, "lexical"), physical = join(root, "physical");
      mkdirSync(lexical); mkdirSync(join(physical, "child"), { recursive: true });
      symlinkSync(join(physical, "child"), join(lexical, "link"));
      const requested = `${lexical}/link/..`;
      expect(realpathSync.native(requested)).toBe(physical);
      expect(NODE_CATALOG_TREE_READS.realpath(requested)).toBe(physical);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("inspects the same skill directory whose root it lists", () => {
    const root = mkdtempSync(join(tmpdir(), "dnko-skill-source-"));
    try {
      const lexical = join(root, "lexical"), physical = join(root, "physical");
      mkdirSync(lexical); mkdirSync(join(physical, "child"), { recursive: true });
      symlinkSync(join(physical, "child"), join(lexical, "link"));
      writeFileSync(join(lexical, "SKILL.md"), "lexical bytes");
      writeFileSync(join(physical, "SKILL.md"), "physical bytes");
      const requested = `${lexical}/link/..`;
      expect(realpathSync.native(requested)).toBe(physical);
      expect(inspectSkillDirectory(NODE_CATALOG_TREE_READS, requested).files["SKILL.md"])
        .toBe(hash(join(physical, "SKILL.md")));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("includes the OS-resolved host temp directory in denied roots", () => {
    const root = mkdtempSync(join(tmpdir(), "dnko-temp-root-"));
    try {
      const lexical = join(root, "lexical"), physical = join(root, "physical");
      mkdirSync(lexical); mkdirSync(join(physical, "child"), { recursive: true });
      symlinkSync(join(physical, "child"), join(lexical, "link"));
      const configured = `${lexical}/link/..`;
      expect(realpathSync.native(configured)).toBe(physical);
      expect(pathJudgeTempRoots({ tempDir: () => configured })).toContain(physical);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
