// workspaces-7qaq (nzmp F010): who may change a rig's archived flag.
//
// An archive or unarchive is a Rig lifecycle transition: the record and its rig.archived / rig.unarchived event commit together
// (RigRecords), then the rule in domain/rig-record-lifecycle.ts finishes it (the archived rig's session rows reconciled, subscribers told).
// The generation swap of a YAML import used to flip the flag through the raw RigRepository write, so the log never learned of it.
//
// The census: every use of the names archiveRig / unarchiveRig in packages/*/src (a call, a value, a computed key, a destructuring),
// other than a method's own declaration, sits in one of the files below, each for the reason given. A new use elsewhere is a writer
// that skips the rule. The raw RigRepository write is still public (tests seed archived rigs through it); this census, not the type, is
// what keeps production code off it.
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const REPO = resolve(import.meta.dirname, "../../..");
const NAMES = /\b(?:un)?archiveRig\b/g;
/** A method's own declaration (interface or class member), not a use. */
const DECLARATION = /^\s*(?:un)?archiveRig\(rigId: RigId\): [A-Za-z]+(?: \{)?;?\s*$/;

const ALLOWED: Record<string, string> = {
  "packages/daemon/src/adapters/sqlite-rig-records.ts": "the RigRecords commit: the raw write, its event and the credential revocation in one transaction",
  "packages/daemon/src/domain/rig-repository.ts": "RigRepository's delegate to its records",
  "packages/daemon/src/domain/rig-record-lifecycle.ts": "the lifecycle rule's transitions over the RigRecords port",
  "packages/daemon/src/adapters/sqlite-rig-materialization-store.ts": "the generation swap, through RigRecords (this.records), completed by afterArchiveCommitted",
};

interface Use { file: string; line: number; text: string }

function usesIn(file: string, text: string): Use[] {
  const uses: Use[] = [];
  text.split("\n").forEach((line, i) => {
    if (DECLARATION.test(line)) return;
    const hits = line.match(NAMES);
    if (hits) for (let n = 0; n < hits.length; n++) uses.push({ file, line: i + 1, text: line.trim() });
  });
  return uses;
}

function sourceFiles(): string[] {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "ls-files", "--", ":(glob)packages/*/src/**/*.ts", ":(glob)packages/*/src/**/*.tsx"], { cwd: REPO, encoding: "utf8" })
    .split("\n").filter(Boolean);
}

describe("workspaces-7qaq: rig archive / unarchive writers census", () => {
  const files = sourceFiles();
  const uses = files.flatMap((file) => usesIn(file, readFileSync(resolve(REPO, file), "utf8")));

  it("the population is the source tree (a wrong filter would read as a clean zero)", () => {
    expect(files.length).toBeGreaterThan(1000);
    expect(files).toContain("packages/daemon/src/domain/rigspec-instantiator.ts");
  });

  it("every use of archiveRig / unarchiveRig sits in a file that goes through the lifecycle rule or is the rule's own commit", () => {
    expect(uses.filter((use) => !(use.file in ALLOWED)).map((use) => `${use.file}:${use.line}: ${use.text}`)).toEqual([]);
  });

  it("each allowed file still uses the names (an entry that no longer applies is removed, not kept)", () => {
    const used = new Set(uses.map((use) => use.file));
    expect(Object.keys(ALLOWED).filter((file) => !used.has(file))).toEqual([]);
  });

  it("the generation swap archives through RigRecords, never the raw RigRepository write", () => {
    const swap = uses.filter((use) => use.file === "packages/daemon/src/adapters/sqlite-rig-materialization-store.ts");
    expect(swap.map((use) => use.text)).toEqual(["const committed = this.records.archiveRig(id);"]);
  });

  describe("the instrument", () => {
    it.each([
      ["a call", "this.deps.rigRepo.unarchiveRig(id);"],
      ["a value", "const flip = repo.archiveRig;"],
      ["a computed key", 'repo["archiveRig"](id);'],
      ["a destructuring", "const { archiveRig } = repo;"],
    ])("counts %s as a use", (_label, line) => {
      expect(usesIn("probe.ts", line)).toHaveLength(1);
    });

    it("does not count a method's own declaration", () => {
      expect(usesIn("probe.ts", ["  archiveRig(rigId: RigId): boolean;", "  unarchiveRig(rigId: RigId): UnarchiveCommitted {"].join("\n"))).toEqual([]);
    });

    it("does not count a longer name that merely contains one", () => {
      expect(usesIn("probe.ts", "reconcileArchivedRigs(rigId); archiveRigRecord(ports, id, req); unarchiveRigRecord(ports, id);")).toEqual([]);
    });
  });
});
