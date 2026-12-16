// OF-63: `rig up` preflight must refuse a seat whose resolved cwd is missing or not a directory.
// tmux does not refuse a missing `-c` directory, it starts the session in $HOME, so without this
// refusal a seat runs in the wrong place and nothing says so. Preflight never creates the directory.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { rigPreflight, preflightValidatedSpec } from "../src/domain/rigspec-preflight.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { getSeatCwdFault, getSeatCwdPresenceError, seatCwdFixAdvice, type PathKind, type PathKinds } from "../src/domain/cwd-resolution.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";

/** A seat folder the stat look sees as `found`; the lstat look sees no link. */
const seeing = (found: PathKind): PathKinds => ({ kindFollowingLinks: () => found, kindOfEntry: () => ({ kind: "absent" }) });
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import type { AgentResolverFsOps } from "../src/domain/agent-resolver.js";
import type { RigSpec as PodRigSpec } from "../src/domain/rigspec-types.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { must } from "./helpers/must.js";

const RIG_ROOT = "/project/rigs/seat-cwd";

function mockFs(files: Record<string, string>): AgentResolverFsOps {
  return {
    readFile: (p: string) => { if (p in files) return must(files[p]); throw new Error(`Not found: ${p}`); },
    exists: (p: string) => p in files,
  };
}

const AGENT_FILES: Record<string, string> = {
  [`${RIG_ROOT}/agents/impl/agent.yaml`]: `name: impl\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []`,
};

function rigYaml(members: { id: string; agentRef: string; runtime: string; cwd: string; profile?: string }[]): string {
  const spec: PodRigSpec = {
    version: "0.2", name: "seat-cwd-rig",
    pods: [{ id: "dev", label: "Dev", members: members.map((m) => ({ ...m, profile: m.profile ?? "default" })), edges: [] }],
    edges: [],
  };
  return RigSpecCodec.serialize(spec);
}

const agentSeat = (cwd: string) => ({ id: "impl", agentRef: "local:agents/impl", runtime: "claude-code", cwd });
const terminalSeat = (cwd: string) => ({ id: "human", agentRef: "builtin:terminal", runtime: "terminal", profile: "none", cwd });

describe("rig up preflight: seat cwd must be an existing directory (OF-63)", () => {
  let tmp: string;
  beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "of63-seat-cwd-"))); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const run = (yaml: string, extra: Record<string, unknown> = {}) =>
    rigPreflight({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, rigSpecYaml: yaml, rigRoot: RIG_ROOT, fsOps: stubOf<NonNullable<Parameters<typeof rigPreflight>[0]["fsOps"]>>(mockFs(AGENT_FILES)), ...extra });

  it("control: an existing directory passes", async () => {
    const result = await run(rigYaml([agentSeat(tmp)]));
    expect(result.errors).toEqual([]);
    expect(result.ready).toBe(true);
  });

  it("refuses an agent seat whose cwd does not exist, naming the seat and the path", async () => {
    const missing = nodePath.join(tmp, "advisor-lead");
    const result = await run(rigYaml([agentSeat(missing)]));
    expect(result.ready).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("dev.impl");
    expect(result.errors[0]).toContain(missing);
    expect(result.errors[0]).toContain("does not exist");
  });

  it("refuses a terminal seat whose cwd does not exist (the terminal branch is a separate site)", async () => {
    const missing = nodePath.join(tmp, "operator-human");
    const result = await run(rigYaml([terminalSeat(missing)]));
    expect(result.ready).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("dev.human");
    expect(result.errors[0]).toContain(missing);
  });

  it("refuses a seat whose cwd is a file, as 'not a directory' (agent and terminal sites)", async () => {
    const file = nodePath.join(tmp, "plain-file");
    fs.writeFileSync(file, "x");
    const result = await run(rigYaml([agentSeat(file), terminalSeat(file)]));
    expect(result.ready).toBe(false);
    expect(result.errors).toHaveLength(2);
    for (const e of result.errors) {
      expect(e).toContain(file);
      expect(e).toContain("not a directory");
    }
  });

  it("refuses a dangling symlink as missing, and accepts a symlink to a directory", async () => {
    const dangling = nodePath.join(tmp, "dangling");
    fs.symlinkSync(nodePath.join(tmp, "nowhere"), dangling);
    const good = nodePath.join(tmp, "good-link");
    fs.symlinkSync(tmp, good);
    expect((await run(rigYaml([agentSeat(dangling)]))).errors[0]).toContain("does not exist");
    expect((await run(rigYaml([agentSeat(good)]))).ready).toBe(true);
  });

  it("judges the --cwd override the seat actually launches in, not the authored cwd", async () => {
    const missingOverride = nodePath.join(tmp, "override-missing");
    const refused = await run(rigYaml([agentSeat(tmp)]), { cwdOverride: missingOverride });
    expect(refused.ready).toBe(false);
    expect(refused.errors[0]).toContain(missingOverride);
    // an authored cwd that is missing no longer matters once the override is an existing directory
    const accepted = await run(rigYaml([agentSeat(nodePath.join(tmp, "authored-missing"))]), { cwdOverride: tmp });
    expect(accepted.errors).toEqual([]);
  });

  it("reports every bad seat, one error each", async () => {
    const result = await run(rigYaml([
      agentSeat(nodePath.join(tmp, "a")),
      { ...agentSeat(nodePath.join(tmp, "b")), id: "second" },
    ]));
    expect(result.errors).toHaveLength(2);
    expect(result.errors[0]).toContain("dev.impl");
    expect(result.errors[1]).toContain("dev.second");
  });

  // OF-81: the first-launch hint is a flag on the refusal, not text cut out of it afterwards.
  it("OF-81: the missing-folder refusal offers changing the spec's cwd on first launch only", async () => {
    const missing = nodePath.join(tmp, "gone");
    const first = await run(rigYaml([agentSeat(missing), { ...terminalSeat(missing), id: "t" }]));
    expect(first.errors).toHaveLength(2);
    for (const e of first.errors) expect(e).toContain(`Create the directory or change the seat's cwd (preflight does not create it)`);

    const spec = RigSpecSchema.normalize(RigSpecCodec.parse(rigYaml([agentSeat(missing), { ...terminalSeat(missing), id: "t" }])) as Record<string, unknown>);
    const fresh = await preflightValidatedSpec(spec, { catalogPathJudgeIo: NODE_PATH_JUDGE_IO, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, rigRoot: RIG_ROOT, fsOps: stubOf<NonNullable<Parameters<typeof preflightValidatedSpec>[1]["fsOps"]>>(mockFs(AGENT_FILES)), specDecidesSeatCwd: false });
    expect(fresh.errors).toHaveLength(2);
    for (const e of fresh.errors) {
      expect(e).toContain(`does not exist; a seat launched there would silently start in $HOME. Create the directory (preflight does not create it)`);
      expect(e).not.toContain("change the seat");
    }
    expect(getSeatCwdPresenceError(missing, nodeCwdFs, false)).toBe(`cwd '${missing}' does not exist; a seat launched there would silently start in $HOME. Create the directory (preflight does not create it)`);
    expect(getSeatCwdPresenceError(missing, nodeCwdFs, true)).toContain("Create the directory or change the seat's cwd");
  });

  it("names a cwd it cannot stat as 'not accessible' (with the errno), not as missing and not as fine", () => {
    const refusal = getSeatCwdPresenceError("/some/seat", seeing({ kind: "unreadable", reason: "EACCES" }));
    expect(refusal).toContain("/some/seat");
    expect(refusal).toContain("not accessible");
    expect(refusal).toContain("EACCES");
    expect(refusal).not.toContain("does not exist");
  });

  it.skipIf(process.getuid?.() === 0)("refuses, as 'not accessible', a seat folder under a directory the daemon cannot search", async () => {
    const parent = nodePath.join(tmp, "locked");
    const seatDir = nodePath.join(parent, "seat");
    fs.mkdirSync(seatDir, { recursive: true });
    fs.chmodSync(parent, 0o000);
    try {
      const result = await run(rigYaml([agentSeat(seatDir)]));
      expect(result.ready).toBe(false);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain("dev.impl");
      expect(result.errors[0]).toContain(seatDir);
      expect(result.errors[0]).toContain("not accessible");
    } finally {
      fs.chmodSync(parent, 0o755);
    }
  });

  it("OF-63 fresh guidance: says to create the folder only when it is absent; otherwise names what is wrong", () => {
    const missing = must(getSeatCwdFault("/s/x", seeing({ kind: "absent" })));
    const locked = must(getSeatCwdFault("/s/x", seeing({ kind: "unreadable", reason: "EACCES" })));
    const file = must(getSeatCwdFault("/s/x", seeing({ kind: "other" })));
    expect(seatCwdFixAdvice("/s/x", missing)).toBe("Create the folder /s/x");
    expect(seatCwdFixAdvice("/s/x", file)).toBe("Fix /s/x: it is not a directory");
    expect(seatCwdFixAdvice("/s/x", locked)).toBe("Fix /s/x: it is not accessible (EACCES)");
    expect(getSeatCwdFault("/s/x", seeing({ kind: "directory" }))).toBeNull();
  });

  // OF-79 N2-1: "Create the folder" only when creating it would work. A path under a file (ENOTDIR) or a dangling symbolic
  // link cannot be created where it is (mkdir fails on both), so the advice names what is wrong instead.
  it("OF-79: a path under a file, or a dangling symbolic link, is not 'missing': the advice says what is wrong, never 'Create'", () => {
    const file = nodePath.join(tmp, "a-file");
    fs.writeFileSync(file, "x");
    const underFile = nodePath.join(file, "seat");
    const link = nodePath.join(tmp, "dangling");
    fs.symlinkSync(nodePath.join(tmp, "no-such-target"), link);
    const absent = nodePath.join(tmp, "absent");

    const underFileFault = must(getSeatCwdFault(underFile, nodeCwdFs));
    const linkFault = must(getSeatCwdFault(link, nodeCwdFs));
    expect(seatCwdFixAdvice(underFile, underFileFault)).toBe(`Fix ${underFile}: it has a parent that is not a directory`);
    expect(seatCwdFixAdvice(link, linkFault)).toBe(`Fix ${link}: it is a symbolic link whose target does not exist`);
    expect(getSeatCwdPresenceError(underFile, nodeCwdFs, true)).toBe(`cwd '${underFile}' has a parent that is not a directory`);
    expect(getSeatCwdPresenceError(link, nodeCwdFs, true)).toBe(`cwd '${link}' is a symbolic link whose target does not exist`);
    // Control: a path with nothing at it is still missing, and creating it is still the advice.
    expect(seatCwdFixAdvice(absent, must(getSeatCwdFault(absent, nodeCwdFs)))).toBe(`Create the folder ${absent}`);
    // And mkdir really fails on both, which is why "Create" would be wrong.
    expect(() => fs.mkdirSync(underFile, { recursive: true })).toThrow();
    expect(() => { fs.mkdirSync(link); }).toThrow();
  });

  // workspaces-iqdj: the preflight's own look (through the catalog's tree reads) tells these apart too, not only getSeatCwdFault.
  it("rig up preflight names a seat cwd under a file, a dangling link, and a file for what they are", async () => {
    const file = nodePath.join(tmp, "a-file");
    fs.writeFileSync(file, "x");
    const link = nodePath.join(tmp, "dangling");
    fs.symlinkSync(nodePath.join(tmp, "no-such-target"), link);
    for (const [cwd, what] of [[nodePath.join(file, "seat"), "has a parent that is not a directory"], [link, "is a symbolic link whose target does not exist"], [file, "is not a directory"]] as const) {
      const result = await run(rigYaml([agentSeat(cwd)]));
      expect(result.errors, cwd).toEqual([expect.stringContaining(`cwd '${cwd}' ${what}`)]);
    }
  });

  it("never creates the missing directory", async () => {
    const missing = nodePath.join(tmp, "must-stay-missing");
    await run(rigYaml([agentSeat(missing), terminalSeat(missing)]));
    expect(fs.existsSync(missing)).toBe(false);
  });

  it("exempts only the directories the launch itself creates (project rig plan)", async () => {
    const created = nodePath.join(tmp, ".workspaces", "dev-impl");
    const other = nodePath.join(tmp, ".workspaces", "dev-other");
    const yaml = rigYaml([agentSeat(created), { ...agentSeat(other), id: "other" }]);
    const result = await run(yaml, { cwdsCreatedByLaunch: [created] });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("dev.other");
    expect(result.errors[0]).toContain(other);
  });
});
