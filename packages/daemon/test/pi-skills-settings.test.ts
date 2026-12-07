// workspaces-sgwi: declarative `pi.skills` in rig.yaml (Rig Spec value object + Pi runtime adapter settings.json reconciliation).

import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import Database from "better-sqlite3";
import { RigSpecSchema, validatePiRetainedMemberFields } from "../src/domain/rigspec-schema.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { normalizePiSkills, type PiSkillOverride } from "../src/domain/pi-skills.js";
import { PiRuntimeAdapter, type PiAdapterFsOps } from "../src/adapters/pi-runtime-adapter.js";
import { PiResumeAdapter } from "../src/adapters/pi-resume.js";
import { applyPiSkillsSettings } from "../src/adapters/pi-settings.js";
import { buildPiRunnerCommand, piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { parseRunnerArgs } from "../src/adapters/pi-runner.js";
import { parsePiTuiRunnerArgs } from "../src/adapters/pi-tui-runner.js";
import { preparePiTuiSeatAgentDir } from "../src/adapters/pi-tui-launch.js";
import { piRetainedFieldLookups } from "../src/adapters/pi-retained-field-lookups.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { ProjectionPlan } from "../src/domain/projection-planner.js";
import { nodeId } from "../src/domain/node-id.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function basePiRig(memberExtra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: "1",
    name: "sgwi-rig",
    pods: [
      {
        id: "build",
        label: "Build",
        members: [
          {
            id: "impl",
            label: "Implementer",
            agent_ref: "local:impl",
            profile: "default",
            runtime: "pi",
            role: "engineer",
            cwd: ".",
            ...memberExtra,
          },
        ],
      },
    ],
  };
}

function mustSkills(raw: string[]): readonly PiSkillOverride[] {
  const normalized = normalizePiSkills(raw);
  if (!normalized) throw new Error(`unexpected invalid fixture skills: ${JSON.stringify(raw)}`);
  return normalized;
}

function realFsOps(): PiAdapterFsOps {
  return {
    readFile: (p: string) => fs.readFileSync(p, "utf8"),
    writeFile: (p: string, content: string) => fs.writeFileSync(p, content, "utf8"),
    exists: (p: string) => fs.existsSync(p),
    mkdirp: (p: string) => {
      fs.mkdirSync(p, { recursive: true });
    },
  };
}

function makeStubTmux(sentCommands: string[] = []): TmuxAdapter {
  const tmux = new TmuxAdapter(() => Promise.resolve(""));
  vi.spyOn(tmux, "hasSession").mockResolvedValue(true);
  vi.spyOn(tmux, "getPaneCommand").mockResolvedValue("node");
  vi.spyOn(tmux, "capturePaneContent").mockResolvedValue("");
  vi.spyOn(tmux, "sendShellCommand").mockImplementation((_session, command) => {
    sentCommands.push(command);
    return Promise.resolve({ ok: true });
  });
  return tmux;
}

function bindingFor(cwd: string, name: string): NodeBinding {
  return {
    id: "binding-sgwi-1",
    nodeId: nodeId("node-sgwi-1"),
    cwd,
    tmuxSession: mintSessionName(name),
    tmuxWindow: null,
    tmuxPane: null,
    updatedAt: timeTextOf("2026-12-07T00:00:00.000Z"),
  };
}

function emptyPlan(cwd: string): ProjectionPlan {
  return {
    runtime: "pi",
    cwd,
    entries: [],
    startup: { files: [], actions: [] },
    conflicts: [],
    noOps: [],
    diagnostics: [],
  };
}

function readJsonRecord(filePath: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`expected JSON object in ${filePath}`);
  }
  return Object.fromEntries(Object.entries(parsed));
}

describe("workspaces-sgwi: rig.yaml pi.skills schema validation, normalization, and codec", () => {
  it("accepts valid Pi native skill override entries (!glob, +path, -path) and normalizes them in order", () => {
    const raw = basePiRig({
      pi: {
        skills: ["!skills/**", "+skills/house-doctrine", "+skills/lessons/SKILL.md", "-skills/noisy"],
      },
    });
    const validation = RigSpecSchema.validate(raw);
    expect(validation.valid, `expected valid spec, got errors: ${validation.errors.join("; ")}`).toBe(true);

    const spec = RigSpecSchema.normalize(raw);
    const member = spec.pods[0]?.members[0];
    expect(member?.piSkills).toEqual([
      "!skills/**",
      "+skills/house-doctrine",
      "+skills/lessons/SKILL.md",
      "-skills/noisy",
    ]);

    const serialized = RigSpecCodec.serialize(spec);
    expect(serialized).toContain("skills:");
    expect(serialized).toContain("!skills/**");
    expect(serialized).toContain("+skills/house-doctrine");
  });

  it("allows pi.skills alongside link_operator_models and alongside model_overrides", () => {
    const withLink = RigSpecSchema.validate(basePiRig({
      pi: { link_operator_models: true, skills: ["!skills/**", "+skills/house-doctrine"] },
    }));
    expect(withLink.valid, withLink.errors.join("; ")).toBe(true);

    const withOverrides = RigSpecSchema.validate(basePiRig({
      model_overrides: { anthropic: { "claude-sonnet": { contextWindow: 200000 } } },
      pi: { skills: ["!skills/**", "+skills/house-doctrine"] },
    }));
    expect(withOverrides.valid, withOverrides.errors.join("; ")).toBe(true);
  });

  it("rejects invalid pi.skills shapes and entries outside Pi 1.8.0 override grammar (!glob, +path, -path)", () => {
    const badCases: Array<{ label: string; member: Record<string, unknown>; pattern: RegExp }> = [
      { label: "non-pi runtime", member: { runtime: "claude-code", pi: { skills: ["!skills/**"] } }, pattern: /only valid when runtime is "pi"/ },
      { label: "empty array", member: { runtime: "pi", pi: { skills: [] } }, pattern: /non-empty/ },
      { label: "non-array", member: { runtime: "pi", pi: { skills: "!skills/**" } }, pattern: /non-empty list/ },
      { label: "non-string element", member: { runtime: "pi", pi: { skills: [42] } }, pattern: /string/ },
      { label: "plain path without prefix", member: { runtime: "pi", pi: { skills: ["skills/house-doctrine"] } }, pattern: /!glob|\+path|-path/ },
      { label: "bare ! prefix", member: { runtime: "pi", pi: { skills: ["!"] } }, pattern: /non-empty/ },
      { label: "bare + prefix", member: { runtime: "pi", pi: { skills: ["+"] } }, pattern: /non-empty/ },
      { label: "bare - prefix", member: { runtime: "pi", pi: { skills: ["-"] } }, pattern: /non-empty/ },
      { label: "space right after prefix", member: { runtime: "pi", pi: { skills: ["! skills/**"] } }, pattern: /whitespace/ },
      { label: "glob wildcard in +path", member: { runtime: "pi", pi: { skills: ["+skills/*"] } }, pattern: /exact path/ },
      { label: "glob wildcard in -path", member: { runtime: "pi", pi: { skills: ["-skills/aws-?"] } }, pattern: /exact path/ },
      { label: "leading/trailing whitespace", member: { runtime: "pi", pi: { skills: [" !skills/**"] } }, pattern: /whitespace|spaces/ },
      { label: "control character", member: { runtime: "pi", pi: { skills: ["!skills/**\n"] } }, pattern: /control/ },
      { label: "duplicate entry", member: { runtime: "pi", pi: { skills: ["!skills/**", "!skills/**"] } }, pattern: /twice|duplicate/ },
      { label: "unknown key in pi", member: { runtime: "pi", pi: { bogus: true } }, pattern: /unknown key/ },
    ];
    for (const tc of badCases) {
      const errors = validatePiRetainedMemberFields(tc.member, "pods[0].members[0]");
      expect(errors.length, `${tc.label}: expected validation error`).toBeGreaterThan(0);
      expect(errors.join("; "), `${tc.label}: unexpected error text`).toMatch(tc.pattern);
    }
  });
});

describe("workspaces-sgwi: migration 147, RigRepository persistence, and retained lookup", () => {
  it("persists and reads pi.skills on nodes and fails loud on damaged stored values", () => {
    const db = new Database(":memory:");
    try {
      migrate(db, ALL_MIGRATIONS);
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = repo.createRig("sgwi-rig");
      const wanted = mustSkills(["!skills/**", "+skills/house-doctrine"]);
      const node = repo.addNode(rig.id, logicalId("build.impl"), { runtime: "pi", piSkills: wanted });
      const bare = repo.addNode(rig.id, logicalId("build.bare"), { runtime: "pi" });

      expect(repo.getNodePiSkills(node.id)).toEqual(["!skills/**", "+skills/house-doctrine"]);
      expect(repo.getNodePiSkills(bare.id)).toBeUndefined();

      db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')")
        .run("sess-1", node.id, "build-impl@sgwi-rig");
      const lookups = piRetainedFieldLookups(db, repo);
      expect(lookups.piSkillsFor(mintSessionName("build-impl@sgwi-rig"))).toEqual(["!skills/**", "+skills/house-doctrine"]);

      db.prepare("UPDATE nodes SET pi_skills = ? WHERE id = ?").run("{not json", node.id);
      expect(() => repo.getNodePiSkills(node.id)).toThrow(/nodes\.pi_skills .* not JSON/);

      db.prepare("UPDATE nodes SET pi_skills = ? WHERE id = ?").run(JSON.stringify(["plain-no-prefix"]), node.id);
      expect(() => repo.getNodePiSkills(node.id)).toThrow(/nodes\.pi_skills .* not valid/);
    } finally {
      db.close();
    }
  });
});

describe("workspaces-sgwi: Pi seat provisioning & launch reconcile agent/settings.json", () => {
  it("provisioning merges pi.skills into existing settings.json keeping packages, changelog versions, and unknown keys", async () => {
    await withTempDir("sgwi-prov-", async (root) => {
      const stateRoot = nodePath.join(root, "state-pi");
      const cwd = nodePath.join(root, "cwd");
      fs.mkdirSync(cwd, { recursive: true });
      const sessionName = "build-impl@sgwi-rig";
      const { agentDir } = piSeatPaths(stateRoot, sessionName);
      fs.mkdirSync(agentDir, { recursive: true });
      const settingsPath = nodePath.join(agentDir, "settings.json");
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({
          packages: ["npm:@example/pi-tools"],
          lastChangelogVersion: "1.8.0",
          extensionChangelogVersions: { "my-ext": "0.2.0" },
          customUnknownKey: { keepMe: true, count: 7 },
        }, null, 2),
        "utf8",
      );

      const adapter = new PiRuntimeAdapter({
        tmux: makeStubTmux(),
        fsOps: realFsOps(),
        stateRoot,
        runnerEntryPath: "/tmp/unused-runner.js",
        piSkillsFor: () => mustSkills(["!skills/**", "+skills/house-doctrine"]),
      });

      const result = await adapter.project(emptyPlan(cwd), bindingFor(cwd, sessionName));
      expect(result.failed).toEqual([]);

      expect(readJsonRecord(settingsPath)).toEqual({
        packages: ["npm:@example/pi-tools"],
        lastChangelogVersion: "1.8.0",
        extensionChangelogVersions: { "my-ext": "0.2.0" },
        customUnknownKey: { keepMe: true, count: 7 },
        skills: ["!skills/**", "+skills/house-doctrine"],
      });

      // Idempotency: re-applying identical skills does not rewrite.
      const second = applyPiSkillsSettings({
        stateRoot,
        agentDir,
        skills: mustSkills(["!skills/**", "+skills/house-doctrine"]),
      });
      expect(second).toEqual({ ok: true, wrote: false, changed: false });
    });
  });

  it("provisioning creates agent/settings.json when absent and pi.skills is declared", async () => {
    await withTempDir("sgwi-fresh-", async (root) => {
      const stateRoot = nodePath.join(root, "state-pi");
      const cwd = nodePath.join(root, "cwd");
      fs.mkdirSync(cwd, { recursive: true });
      const sessionName = "build-impl@sgwi-rig";

      const adapter = new PiRuntimeAdapter({
        tmux: makeStubTmux(),
        fsOps: realFsOps(),
        stateRoot,
        runnerEntryPath: "/tmp/unused-runner.js",
        piSkillsFor: () => mustSkills(["!skills/**"]),
      });

      const result = await adapter.project(emptyPlan(cwd), bindingFor(cwd, sessionName));
      expect(result.failed).toEqual([]);
      const settingsPath = nodePath.join(piSeatPaths(stateRoot, sessionName).agentDir, "settings.json");
      expect(readJsonRecord(settingsPath)).toEqual({ skills: ["!skills/**"] });
    });
  });

  it("changes nothing in settings.json when the spec omits pi.skills (existing untouched, absent not created)", async () => {
    await withTempDir("sgwi-noop-", async (root) => {
      const stateRoot = nodePath.join(root, "state-pi");
      const cwd = nodePath.join(root, "cwd");
      fs.mkdirSync(cwd, { recursive: true });
      const existingSeat = "build-existing@sgwi-rig";
      const missingSeat = "build-missing@sgwi-rig";
      const { agentDir } = piSeatPaths(stateRoot, existingSeat);
      fs.mkdirSync(agentDir, { recursive: true });
      const settingsPath = nodePath.join(agentDir, "settings.json");
      const original = '{\n  "packages": ["npm:@example/pi-tools"],\n  "customKey": 1\n}\n';
      fs.writeFileSync(settingsPath, original, "utf8");

      const adapter = new PiRuntimeAdapter({
        tmux: makeStubTmux(),
        fsOps: realFsOps(),
        stateRoot,
        runnerEntryPath: "/tmp/unused-runner.js",
      });

      const r1 = await adapter.project(emptyPlan(cwd), bindingFor(cwd, existingSeat));
      expect(r1.failed).toEqual([]);
      expect(fs.readFileSync(settingsPath, "utf8")).toBe(original);

      const r2 = await adapter.project(emptyPlan(cwd), bindingFor(cwd, missingSeat));
      expect(r2.failed).toEqual([]);
      expect(fs.existsSync(nodePath.join(piSeatPaths(stateRoot, missingSeat).agentDir, "settings.json"))).toBe(false);
    });
  });

  it("refuses symlinked settings.json, symlinked agentDir, invalid JSON, comments, and unsafe integers", async () => {
    await withTempDir("sgwi-safety-", (root) => {
      const stateRoot = nodePath.join(root, "state-pi");
      const skills = mustSkills(["!skills/**"]);

      // 1. Symlinked settings.json
      const s1 = piSeatPaths(stateRoot, "seat-s1@sgwi").agentDir;
      fs.mkdirSync(s1, { recursive: true });
      const outside = nodePath.join(root, "outside.json");
      fs.writeFileSync(outside, '{"keep":true}\n', "utf8");
      fs.symlinkSync(outside, nodePath.join(s1, "settings.json"));
      const resLink = applyPiSkillsSettings({ stateRoot, agentDir: s1, skills });
      expect(resLink.ok).toBe(false);
      if (!resLink.ok) expect(resLink.error).toMatch(/is a symlink \(to /);
      expect(fs.readFileSync(outside, "utf8")).toBe('{"keep":true}\n');

      // 2. Symlinked agentDir
      const realDir = nodePath.join(root, "real-agent");
      fs.mkdirSync(realDir, { recursive: true });
      const s2Root = piSeatPaths(stateRoot, "seat-s2@sgwi").seatRoot;
      fs.mkdirSync(s2Root, { recursive: true });
      const s2Agent = nodePath.join(s2Root, "agent");
      fs.symlinkSync(realDir, s2Agent);
      const resDir = applyPiSkillsSettings({ stateRoot, agentDir: s2Agent, skills });
      expect(resDir.ok).toBe(false);
      if (!resDir.ok) expect(resDir.error).toMatch(/is a symlink/);

      // 3. Invalid JSON
      const s3 = piSeatPaths(stateRoot, "seat-badjson@sgwi").agentDir;
      fs.mkdirSync(s3, { recursive: true });
      fs.writeFileSync(nodePath.join(s3, "settings.json"), "{ broken", "utf8");
      const resBad = applyPiSkillsSettings({ stateRoot, agentDir: s3, skills });
      expect(resBad.ok).toBe(false);
      if (!resBad.ok) expect(resBad.error).toMatch(/not valid JSON/);

      // 4. Comments (JSONC)
      const s4 = piSeatPaths(stateRoot, "seat-jsonc@sgwi").agentDir;
      fs.mkdirSync(s4, { recursive: true });
      fs.writeFileSync(nodePath.join(s4, "settings.json"), '// comment\n{"packages": []}\n', "utf8");
      const resJsonc = applyPiSkillsSettings({ stateRoot, agentDir: s4, skills });
      expect(resJsonc.ok).toBe(false);
      if (!resJsonc.ok) expect(resJsonc.error).toMatch(/comments/);

      // 5. Unsafe integer > 2^53
      const s5 = piSeatPaths(stateRoot, "seat-bigint@sgwi").agentDir;
      fs.mkdirSync(s5, { recursive: true });
      fs.writeFileSync(nodePath.join(s5, "settings.json"), '{"big": 9007199254740993}\n', "utf8");
      const resBig = applyPiSkillsSettings({ stateRoot, agentDir: s5, skills });
      expect(resBig.ok).toBe(false);
      if (!resBig.ok) expect(resBig.error).toMatch(/2\^53/);
    });
  });

  it("launch, resume, runner arg parsers, and TUI agentDir prep carry and reconcile --skills", async () => {
    await withTempDir("sgwi-launch-", async (root) => {
      const stateRoot = nodePath.join(root, "state-pi");
      const cwd = nodePath.join(root, "cwd");
      fs.mkdirSync(cwd, { recursive: true });
      const sessionName = "build-impl@sgwi-rig";
      const skills = mustSkills(["!skills/**", "+skills/house-doctrine"]);

      // Command builder + RPC & TUI arg parsers
      const cmd = buildPiRunnerCommand({
        runtime: "pi",
        runnerEntryPath: "/opt/pi-runner.js",
        sessionName: mintSessionName(sessionName),
        stateRoot,
        cwd,
        trust: "no-approve",
        launchId: "launch-1",
        piSkills: skills,
      });
      expect(cmd).toContain("--skills");
      expect(cmd).toContain("!skills/**");

      const bareCmd = buildPiRunnerCommand({
        runtime: "pi",
        runnerEntryPath: "/opt/pi-runner.js",
        sessionName: mintSessionName(sessionName),
        stateRoot,
        cwd,
        trust: "no-approve",
        launchId: "launch-2",
      });
      expect(bareCmd).not.toContain("--skills");

      const baseArgv = ["--session-name", sessionName, "--state-root", stateRoot, "--cwd", cwd, "--launch-id", "l1", "--no-approve"];
      const rpcParsed = parseRunnerArgs([...baseArgv, "--skills", JSON.stringify(skills)]);
      expect(rpcParsed.piSkills).toEqual(["!skills/**", "+skills/house-doctrine"]);
      expect(() => parseRunnerArgs([...baseArgv, "--skills", "[]"])).toThrow(/--skills/);

      const tuiParsed = parsePiTuiRunnerArgs([...baseArgv, "--skills", JSON.stringify(skills)]);
      expect(tuiParsed.piSkills).toEqual(["!skills/**", "+skills/house-doctrine"]);
      expect(() => parsePiTuiRunnerArgs([...baseArgv, "--skills", '["bad-entry"]'])).toThrow(/--skills/);

      // TUI agentDir prep reconciles settings.json preserving existing keys
      const { agentDir, sessionsDir } = piSeatPaths(stateRoot, sessionName);
      fs.mkdirSync(agentDir, { recursive: true });
      fs.mkdirSync(sessionsDir, { recursive: true });
      const settingsPath = nodePath.join(agentDir, "settings.json");
      fs.writeFileSync(settingsPath, JSON.stringify({ packages: ["npm:@example/pkg"], keep: "yes" }), "utf8");

      const prepared = preparePiTuiSeatAgentDir({ stateRoot, sessionName, piSkills: skills });
      expect(prepared).toEqual({ ok: true });
      expect(readJsonRecord(settingsPath)).toEqual({
        packages: ["npm:@example/pkg"],
        keep: "yes",
        skills: ["!skills/**", "+skills/house-doctrine"],
      });

      // Resume reconciles settings.json and passes --skills in the tmux command
      const sent: string[] = [];
      const sessionFile = nodePath.join(sessionsDir, "sess.jsonl");
      fs.writeFileSync(sessionFile, "{}\n", "utf8");
      const resumeAdapter = new PiResumeAdapter(
        makeStubTmux(sent),
        realFsOps(),
        { stateRoot, runnerEntryPath: "/opt/pi-runner.js" },
        {
          piSkillsFor: () => mustSkills(["!skills/**", "+skills/lessons"]),
          newLaunchId: () => "resume-1",
          sleep: () => Promise.resolve(),
        },
      );
      await resumeAdapter.resume(mintSessionName(sessionName), "pi_session_file", sessionFile, cwd);
      expect(sent[0]).toContain("--skills");
      expect(sent[0]).toContain("+skills/lessons");
      expect(readJsonRecord(settingsPath)).toEqual({
        packages: ["npm:@example/pkg"],
        keep: "yes",
        skills: ["!skills/**", "+skills/lessons"],
      });
    });
  });
});
