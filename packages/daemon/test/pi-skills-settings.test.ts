// workspaces-sgwi: declarative `pi.skills` in rig.yaml (Rig Spec value object + Pi runtime adapter settings.json reconciliation).

import { systemClock } from "../src/adapters/system-clock.js";
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import Database from "better-sqlite3";
import { RigSpecSchema, validatePiRetainedMemberFields } from "../src/domain/rigspec-schema.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { RigSpecExporter } from "../src/domain/rigspec-exporter.js";
import { selectSpecHostOverlay } from "../src/domain/rigspec-host-overlay.js";
import { normalizePiSkills, type PiSkillOverride } from "../src/domain/provider/pi/pi-skills.js";
import { PiRuntimeAdapter, type PiAdapterFsOps } from "../src/adapters/pi-runtime-adapter.js";
import { PiResumeAdapter } from "../src/adapters/pi-resume.js";
import { applyPiProjectSkillsSettings, applyPiSkillsSettings } from "../src/adapters/pi-settings.js";
import { buildPiRunnerCommand, piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { parseRunnerArgs } from "../src/adapters/pi-runner.js";
import { parsePiTuiRunnerArgs } from "../src/adapters/pi-tui-runner.js";
import { preparePiTuiSeatAgentDir } from "../src/adapters/pi-tui-launch.js";
import { piRetainedFieldLookups } from "../src/adapters/pi-retained-field-lookups.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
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
    writeFile: (p: string, content: string) => { fs.writeFileSync(p, content, "utf8"); },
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
    const badCases: { label: string; member: Record<string, unknown>; pattern: RegExp }[] = [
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
      clock: systemClock,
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
      clock: systemClock,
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
      clock: systemClock,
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

      // TUI agentDir prep reconciles both agent/settings.json and <cwd>/.pi/settings.json preserving existing keys
      const { agentDir, sessionsDir } = piSeatPaths(stateRoot, sessionName);
      fs.mkdirSync(agentDir, { recursive: true });
      fs.mkdirSync(sessionsDir, { recursive: true });
      const settingsPath = nodePath.join(agentDir, "settings.json");
      fs.writeFileSync(settingsPath, JSON.stringify({ packages: ["npm:@example/pkg"], keep: "yes" }), "utf8");
      const projectPiDir = nodePath.join(cwd, ".pi");
      fs.mkdirSync(projectPiDir, { recursive: true });
      const projectSettingsPath = nodePath.join(projectPiDir, "settings.json");
      fs.writeFileSync(projectSettingsPath, JSON.stringify({ theme: "dark", customProjectKey: 42 }), "utf8");

      const prepared = preparePiTuiSeatAgentDir({ stateRoot, sessionName, cwd, piSkills: skills });
      expect(prepared).toEqual({ ok: true });
      expect(readJsonRecord(settingsPath)).toEqual({
        packages: ["npm:@example/pkg"],
        keep: "yes",
        skills: ["!skills/**", "+skills/house-doctrine"],
      });
      expect(readJsonRecord(projectSettingsPath)).toEqual({
        theme: "dark",
        customProjectKey: 42,
        skills: ["!skills/**", "+skills/house-doctrine"],
      });

      // Resume reconciles both settings files and passes --skills in the tmux command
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
      expect(readJsonRecord(projectSettingsPath)).toEqual({
        theme: "dark",
        customProjectKey: 42,
        skills: ["!skills/**", "+skills/lessons"],
      });
    });
  });

  it("B1: host overlay merges pi subkeys without clobbering siblings, clears skills on null, and round-trips through RigSpecCodec", () => {
    const mustRecord = (value: unknown): Record<string, unknown> => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error("expected plain object");
      }
      return Object.fromEntries(Object.entries(value));
    };
    const selectStu = (raw: Record<string, unknown>): Record<string, unknown> => {
      const sel = selectSpecHostOverlay(raw, { hostName: "stu" });
      if (!sel.ok) throw new Error(sel.error);
      return sel.raw;
    };

    // 1. Base has link_operator_models: true; host overlay sets pi.skills -> BOTH survive
    const baseWithLink = basePiRig({ pi: { link_operator_models: true } });
    baseWithLink["hosts"] = {
      stu: { members: { "build.impl": { pi: { skills: ["!skills/**", "+skills/lessons"] } } } },
    };
    expect(RigSpecSchema.validate(baseWithLink).valid).toBe(true);
    const eff1 = selectStu(baseWithLink);
    expect(RigSpecSchema.validate(eff1).valid).toBe(true);
    const norm1 = RigSpecSchema.normalize(eff1);
    expect(norm1.pods[0]?.members[0]?.piLinkOperatorModels).toBe(true);
    expect(norm1.pods[0]?.members[0]?.piSkills).toEqual(["!skills/**", "+skills/lessons"]);

    const rt1 = mustRecord(RigSpecCodec.parse(RigSpecCodec.serialize(RigSpecSchema.normalize(baseWithLink))));
    expect(RigSpecSchema.validate(rt1).valid).toBe(true);
    const rt1Norm = RigSpecSchema.normalize(selectStu(rt1));
    expect(rt1Norm.pods[0]?.members[0]?.piLinkOperatorModels).toBe(true);
    expect(rt1Norm.pods[0]?.members[0]?.piSkills).toEqual(["!skills/**", "+skills/lessons"]);

    // 2. Base has pi.skills; host overlay sets link_operator_models: true -> BOTH survive
    const baseWithSkills = basePiRig({ pi: { skills: ["!skills/**", "+skills/house-doctrine"] } });
    baseWithSkills["hosts"] = {
      stu: { members: { "build.impl": { pi: { link_operator_models: true } } } },
    };
    expect(RigSpecSchema.validate(baseWithSkills).valid).toBe(true);
    const norm2 = RigSpecSchema.normalize(selectStu(baseWithSkills));
    expect(norm2.pods[0]?.members[0]?.piLinkOperatorModels).toBe(true);
    expect(norm2.pods[0]?.members[0]?.piSkills).toEqual(["!skills/**", "+skills/house-doctrine"]);

    // 3. Base has both link_operator_models and skills; host overlay sets pi: { skills: null } -> clears skills, keeps link_operator_models
    const baseWithBoth = basePiRig({ pi: { link_operator_models: true, skills: ["!skills/**", "+skills/lessons"] } });
    baseWithBoth["hosts"] = {
      stu: { members: { "build.impl": { pi: { skills: null } } } },
    };
    expect(RigSpecSchema.validate(baseWithBoth).valid).toBe(true);
    const norm3 = RigSpecSchema.normalize(selectStu(baseWithBoth));
    expect(norm3.pods[0]?.members[0]?.piLinkOperatorModels).toBe(true);
    expect(norm3.pods[0]?.members[0]?.piSkills).toBeUndefined();

    const rt3 = mustRecord(RigSpecCodec.parse(RigSpecCodec.serialize(RigSpecSchema.normalize(baseWithBoth))));
    expect(RigSpecSchema.validate(rt3).valid).toBe(true);
    const rt3Norm = RigSpecSchema.normalize(selectStu(rt3));
    expect(rt3Norm.pods[0]?.members[0]?.piLinkOperatorModels).toBe(true);
    expect(rt3Norm.pods[0]?.members[0]?.piSkills).toBeUndefined();

    // 4. Base has only pi.skills; host overlay sets pi: { skills: null } -> clears whole pi block cleanly
    const baseSkillsOnly = basePiRig({ pi: { skills: ["!skills/**"] } });
    baseSkillsOnly["hosts"] = {
      stu: { members: { "build.impl": { pi: { skills: null } } } },
    };
    expect(RigSpecSchema.validate(baseSkillsOnly).valid).toBe(true);
    const norm4 = RigSpecSchema.normalize(selectStu(baseSkillsOnly));
    expect(norm4.pods[0]?.members[0]?.piSkills).toBeUndefined();
    expect(norm4.pods[0]?.members[0]?.piLinkOperatorModels).toBeUndefined();

    // 5. Unknown key set to null inside host overlay pi is still rejected
    const baseBadSubkey = basePiRig({ pi: { skills: ["!skills/**"] } });
    baseBadSubkey["hosts"] = {
      stu: { members: { "build.impl": { pi: { bogus: null } } } },
    };
    expect(RigSpecSchema.validate(baseBadSubkey).valid).toBe(false);
  });

  it("B2 & B3: direct undefined no-op, array root refusal, non-array skills reconcile, and <cwd>/.pi/settings.json project overrides", async () => {
    await withTempDir("sgwi-b2b3-", (root) => {
      const stateRoot = nodePath.join(root, "state-pi");
      const agentDir = piSeatPaths(stateRoot, "seat-noop@sgwi").agentDir;
      const cwd = nodePath.join(root, "seat-cwd");
      fs.mkdirSync(agentDir, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });
      const skills = mustSkills(["!skills/**", "+skills/house-doctrine"]);

      // M3 kill: direct calls with skills: undefined touch nothing (neither settings.json nor <cwd>/.pi)
      expect(applyPiSkillsSettings({ stateRoot, agentDir, skills: undefined })).toEqual({ ok: true, wrote: false, changed: false });
      expect(fs.existsSync(nodePath.join(agentDir, "settings.json"))).toBe(false);
      expect(applyPiProjectSkillsSettings({ cwd, skills: undefined })).toEqual({ ok: true, wrote: false, changed: false });
      expect(fs.existsSync(nodePath.join(cwd, ".pi"))).toBe(false);

      // Non-object JSON root (`[]`) refused without clobbering
      const agentSettings = nodePath.join(agentDir, "settings.json");
      fs.writeFileSync(agentSettings, "[]\n", "utf8");
      const arrRes = applyPiSkillsSettings({ stateRoot, agentDir, skills });
      expect(arrRes.ok).toBe(false);
      if (!arrRes.ok) expect(arrRes.error).toMatch(/not a JSON object/);
      expect(fs.readFileSync(agentSettings, "utf8")).toBe("[]\n");

      // Non-array `"skills"` field is reconciled cleanly while preserving sibling keys
      fs.writeFileSync(agentSettings, JSON.stringify({ skills: "not-an-array", packages: ["npm:@example/pkg"], customKey: 9 }), "utf8");
      const nonArrRes = applyPiSkillsSettings({ stateRoot, agentDir, skills });
      expect(nonArrRes).toEqual({ ok: true, wrote: true, changed: true });
      expect(readJsonRecord(agentSettings)).toEqual({
        skills: ["!skills/**", "+skills/house-doctrine"],
        packages: ["npm:@example/pkg"],
        customKey: 9,
      });

      // B3: <cwd>/.pi/settings.json reconciles projectOverrides.skills, preserves other keys, leaves <cwd>/.agents/skills/ intact, and refuses symlinks
      const leftoverSkill = nodePath.join(cwd, ".agents", "skills", "leftover-codex", "SKILL.md");
      fs.mkdirSync(nodePath.dirname(leftoverSkill), { recursive: true });
      fs.writeFileSync(leftoverSkill, "---\nname: leftover-codex\ndescription: leftover\n---\n", "utf8");
      const piDir = nodePath.join(cwd, ".pi");
      fs.mkdirSync(piDir, { recursive: true });
      const projSettings = nodePath.join(piDir, "settings.json");
      fs.writeFileSync(projSettings, JSON.stringify({ packages: ["npm:@example/proj"], extra: true }), "utf8");

      const proj1 = applyPiProjectSkillsSettings({ cwd, skills });
      expect(proj1).toEqual({ ok: true, wrote: true, changed: true });
      expect(readJsonRecord(projSettings)).toEqual({
        packages: ["npm:@example/proj"],
        extra: true,
        skills: ["!skills/**", "+skills/house-doctrine"],
      });
      // Leftover .agents/skills file stays untouched on disk (filtered via projectOverrides.skills instead of deleted)
      expect(fs.existsSync(leftoverSkill)).toBe(true);
      // Idempotent second call
      expect(applyPiProjectSkillsSettings({ cwd, skills })).toEqual({ ok: true, wrote: false, changed: false });

      // Symlinked .pi dir refused
      const symCwd = nodePath.join(root, "sym-cwd");
      fs.mkdirSync(symCwd, { recursive: true });
      fs.symlinkSync(piDir, nodePath.join(symCwd, ".pi"));
      const symRes = applyPiProjectSkillsSettings({ cwd: symCwd, skills });
      expect(symRes.ok).toBe(false);
      if (!symRes.ok) expect(symRes.error).toMatch(/is a symlink/);
    });
  });

  it("B2 (M6): PiRuntimeAdapter.launchHarness reconciles both agent/settings.json and <cwd>/.pi/settings.json before sending --skills", async () => {
    await withTempDir("sgwi-launch-harness-", async (root) => {
      const stateRoot = nodePath.join(root, "state-pi");
      const cwd = nodePath.join(root, "seat-cwd");
      const sessionName = "build-impl@sgwi-launch";
      const paths = piSeatPaths(stateRoot, sessionName);
      fs.mkdirSync(paths.agentDir, { recursive: true });
      fs.mkdirSync(paths.sessionsDir, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });

      const agentSettingsPath = nodePath.join(paths.agentDir, "settings.json");
      fs.writeFileSync(agentSettingsPath, JSON.stringify({ packages: ["npm:@example/a"], keepAgent: true }), "utf8");
      fs.mkdirSync(nodePath.join(cwd, ".pi"), { recursive: true });
      const projSettingsPath = nodePath.join(cwd, ".pi", "settings.json");
      fs.writeFileSync(projSettingsPath, JSON.stringify({ keepProject: "yes" }), "utf8");

      const sent: string[] = [];
      let agentSeenBeforeSend: Record<string, unknown> | null = null;
      let projSeenBeforeSend: Record<string, unknown> | null = null;
      const tmux = new TmuxAdapter(() => Promise.resolve(""));
      vi.spyOn(tmux, "sendShellCommand").mockImplementation((_session, text) => {
        sent.push(text);
        agentSeenBeforeSend = readJsonRecord(agentSettingsPath);
        projSeenBeforeSend = readJsonRecord(projSettingsPath);
        const readySessionFile = nodePath.join(paths.sessionsDir, "ready.jsonl");
        fs.writeFileSync(readySessionFile, "{}\n", "utf8");
        fs.writeFileSync(paths.runnerStatePath, JSON.stringify({
          launchId: "launch-m6",
          ready: true,
          sessionFile: readySessionFile,
          pid: process.pid,
          updatedAt: new Date().toISOString(),
        }), "utf8");
        return Promise.resolve({ ok: true });
      });

      const skills = mustSkills(["!skills/**", "+skills/house-doctrine"]);
      const adapter = new PiRuntimeAdapter({
      clock: systemClock,
        tmux,
        fsOps: realFsOps(),
        stateRoot,
        runnerEntryPath: "/opt/pi-runner.js",
        piSkillsFor: () => skills,
        newLaunchId: () => "launch-m6",
        sleep: () => Promise.resolve(),
      });

      const binding: NodeBinding = {
        id: "bind-m6",
        nodeId: nodeId("node-m6"),
        attachmentType: "tmux",
        tmuxSession: mintSessionName(sessionName),
        tmuxWindow: null,
        tmuxPane: null,
        terminalAddress: null,
        updatedAt: timeTextOf(new Date().toISOString()),
        cwd,
      };
      const result = await adapter.launchHarness(binding, { name: mintSessionName(sessionName) });
      expect(result.ok).toBe(true);
      expect(sent[0]).toContain("--skills");
      expect(agentSeenBeforeSend).toEqual({
        packages: ["npm:@example/a"],
        keepAgent: true,
        skills: ["!skills/**", "+skills/house-doctrine"],
      });
      expect(projSeenBeforeSend).toEqual({
        keepProject: "yes",
        skills: ["!skills/**", "+skills/house-doctrine"],
      });
    });
  });

  it("B2 (M8 & M10): RigSpecExporter round-trips pi.skills and setNodePiRetainedFields sets, updates, clears, and repairs damaged pi_skills", () => {
    const db = new Database(":memory:");
    try {
      migrate(db, ALL_MIGRATIONS);
      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const podRepo = new SqlitePodRepository(db);
      const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
      const rig = rigRepo.createRig("sgwi-export-rig");
      const pod = podRepo.createPod(rig.id, "build", "Build", { summary: "build pod" });
      const initialSkills = mustSkills(["!skills/**", "+skills/lessons"]);
      const node = rigRepo.addNode(rig.id, logicalId("build.impl"), {
        runtime: "pi",
        cwd: ".",
        podId: pod.id,
        agentRef: "local:impl",
        profile: "default",
        piSkills: initialSkills,
      });

      // M8 kill: RigSpecExporter.exportRig includes piSkills and RigSpecCodec round-trips it
      const exporter = new RigSpecExporter({ rigRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, podRepo });
      const exported = exporter.exportRig(rig.id);
      if (!("pods" in exported)) throw new Error("expected pod-aware exported spec");
      expect(exported.pods[0]?.members[0]?.piSkills).toEqual(["!skills/**", "+skills/lessons"]);
      const reparsedRaw = RigSpecCodec.parse(RigSpecCodec.serialize(exported));
      if (typeof reparsedRaw !== "object" || reparsedRaw === null || Array.isArray(reparsedRaw)) {
        throw new Error("expected object reparsed spec");
      }
      const reparsed = Object.fromEntries(Object.entries(reparsedRaw));
      expect(RigSpecSchema.validate(reparsed).valid).toBe(true);
      expect(RigSpecSchema.normalize(reparsed).pods[0]?.members[0]?.piSkills).toEqual(["!skills/**", "+skills/lessons"]);

      // M10 kill: setNodePiRetainedFields sets, updates, clears, and repairs damaged pi_skills
      const updatedSkills = mustSkills(["!skills/**", "+skills/house-doctrine"]);
      expect(rigRepo.setNodePiRetainedFields(node.id, { envPassthrough: [], modelOverrides: undefined, piLinkOperatorModels: false, piSkills: updatedSkills })).toBe(true);
      expect(rigRepo.getNodePiSkills(node.id)).toEqual(["!skills/**", "+skills/house-doctrine"]);

      // Clear pi.skills
      expect(rigRepo.setNodePiRetainedFields(node.id, { envPassthrough: [], modelOverrides: undefined, piLinkOperatorModels: false })).toBe(true);
      expect(rigRepo.getNodePiSkills(node.id)).toBeUndefined();

      // Set from absent
      expect(rigRepo.setNodePiRetainedFields(node.id, { envPassthrough: [], modelOverrides: undefined, piLinkOperatorModels: false, piSkills: initialSkills })).toBe(true);
      expect(rigRepo.getNodePiSkills(node.id)).toEqual(["!skills/**", "+skills/lessons"]);

      // Repair damaged stored JSON via setNodePiRetainedFields
      db.prepare("UPDATE nodes SET pi_skills = ? WHERE id = ?").run("{broken", node.id);
      expect(() => rigRepo.getNodePiSkills(node.id)).toThrow(/pi_skills/);
      expect(rigRepo.setNodePiRetainedFields(node.id, { envPassthrough: [], modelOverrides: undefined, piLinkOperatorModels: false, piSkills: updatedSkills })).toBe(true);
      expect(rigRepo.getNodePiSkills(node.id)).toEqual(["!skills/**", "+skills/house-doctrine"]);
    } finally {
      db.close();
    }
  });

  it("PiRuntimeAdapter.prototype.project with empty entries succeeds when called on an unconstructed receiver without piSkillsFor (b197J restore-claude-activity regression)", async () => {
    const emptyPlan: ProjectionPlan = {
      runtime: "pi",
      cwd: "/tmp",
      entries: [],
      startup: { files: [], actions: [] },
      conflicts: [],
      diagnostics: [],
      noOps: [],
    };
    const binding: NodeBinding = {
      id: "b-detached",
      nodeId: nodeId("n-detached"),
      tmuxSession: mintSessionName("seat@restore"),
      tmuxWindow: null,
      tmuxPane: null,
      updatedAt: timeTextOf(""),
      cwd: "/tmp",
    };
    const detachedProject = PiRuntimeAdapter.prototype.project.bind({ runtime: "pi" });
    const result = await detachedProject(emptyPlan, binding);
    expect(result).toEqual({ projected: [], skipped: [], failed: [] });
  });

  it("B1 (fix2): PiRuntimeAdapter.launchHarness succeeds without piSkillsFor (both omitted dep and detached receiver)", async () => {
    await withTempDir("sgwi-launch-no-skills-", async (dir) => {
      const stateRoot = nodePath.join(dir, "state/pi");
      const cwd = nodePath.join(dir, "workspace");
      const sessionName = "build-impl@demo";
      const paths = piSeatPaths(stateRoot, mintSessionName(sessionName));
      fs.mkdirSync(paths.sessionsDir, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });

      const sent: string[] = [];
      const tmux = new TmuxAdapter(() => Promise.resolve(""));
      vi.spyOn(tmux, "sendShellCommand").mockImplementation((_session, text) => {
        sent.push(text);
        const readySessionFile = nodePath.join(paths.sessionsDir, "ready.jsonl");
        fs.writeFileSync(readySessionFile, "{}\n", "utf8");
        fs.writeFileSync(paths.runnerStatePath, JSON.stringify({
          launchId: "launch-no-skills",
          ready: true,
          sessionFile: readySessionFile,
          pid: process.pid,
          updatedAt: new Date().toISOString(),
        }), "utf8");
        return Promise.resolve({ ok: true });
      });

      const binding: NodeBinding = {
        id: "bind-no-skills",
        nodeId: nodeId("node-no-skills"),
        attachmentType: "tmux",
        tmuxSession: mintSessionName(sessionName),
        tmuxWindow: null,
        tmuxPane: null,
        terminalAddress: null,
        updatedAt: timeTextOf(new Date().toISOString()),
        cwd,
      };

      // 1. Real PiRuntimeAdapter with piSkillsFor omitted (this.piSkillsFor === undefined)
      const adapter = new PiRuntimeAdapter({
      clock: systemClock,
        tmux,
        fsOps: realFsOps(),
        stateRoot,
        runnerEntryPath: "/opt/pi-runner.js",
        newLaunchId: () => "launch-no-skills",
        sleep: () => Promise.resolve(),
      });
      const res1 = await adapter.launchHarness(binding, { name: mintSessionName(sessionName) });
      expect(res1.ok).toBe(true);
      expect(sent[0]).not.toContain("--skills");
      expect(fs.existsSync(nodePath.join(paths.agentDir, "settings.json"))).toBe(false);
      expect(fs.existsSync(nodePath.join(cwd, ".pi", "settings.json"))).toBe(false);

      // 2. Detached receiver without piSkillsFor (also kills constructor-default + unguarded call mutants)
      const detachedFields = Object.fromEntries(
        Object.entries(adapter).filter(([key]) => key !== "piSkillsFor"),
      );
      const detachedLaunch = PiRuntimeAdapter.prototype.launchHarness.bind(
        Object.assign(Object.create(PiRuntimeAdapter.prototype), detachedFields),
      );
      const res2 = await detachedLaunch(binding, { name: mintSessionName(sessionName) });
      expect(res2.ok).toBe(true);
      expect(sent[1]).not.toContain("--skills");
    });
  });
});
