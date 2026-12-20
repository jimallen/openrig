// workspaces-9a3bx: seat skills drift must report non-catalog persona skills (for example shared:rig-graph imported via
// shipped:agents/shared, or a persona's own non-catalog skill) missing from the seat's runtime skills folder
// (.claude/skills on claude-code, .agents/skills on codex), and extra non-persona, non-catalog skills on disk, while
// keeping catalog-managed skill behaviour unchanged. Pure in-memory fakes for all filesystem ports: no live daemon, no
// ~/.openrig, no stu.
import nodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import { podRigInstantiatorOverSqlite } from "./helpers/pod-instantiator.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { fixedHostEnvironment, launchHostOf } from "./helpers/host-environment.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { composeNodeLauncher, composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import type { GuardedRigSpecFsOps } from "../src/domain/agent-resolver.js";
import type { SpecSourceTrust } from "../src/domain/recorded-spec-source-judge.js";
import type { CatalogTreeReads, TreeStat } from "../src/domain/skill/skill-catalog-tree-reads.js";
import type { CatalogRepositoryReads } from "../src/domain/skill/skill-catalog-repository-reads.js";
import type { PathJudgeIo } from "../src/domain/provider/ports.js";
import { UNJUDGED_CATALOG_ROOT } from "./helpers/catalog-root-trust.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { parseInstant, type Clock } from "../src/domain/time-values.js";
import type { GuardedReadOps } from "../src/domain/credential-file.js";
import {
  compareSeatPersonaSkills,
  inspectLiveSeatPersonaSkills,
  isSkillDriftRuntime,
  mergeSeatSkillDrift,
  type RuntimeSkillsFolderPort,
  type RuntimeSkillsFolderRead,
  type SeatExpectedPersonaSkillsPort,
  type SeatSkillDriftStatus,
} from "../src/domain/seat-skill-drift.js";
import { createNodeRuntimeSkillsFolder, type NodeRuntimeSkillsFsLike } from "../src/adapters/node-runtime-skills-folder.js";
import type { ProjectionFileOps } from "../src/domain/skill/skill-catalog.js";
import { stubOf } from "./helpers/tmux-stub.js";

const SPEC_ROOT = "/virtual/rigs/team";
const SPEC_PATH = `${SPEC_ROOT}/rig.yaml`;
const SHIPPED_ROOT = "/virtual/shipped";
const SEAT_CWD = "/virtual/seat-cwd";
const FIXED_TIME = "2025-03-14T15:09:26.000Z";
const FIXED_CLOCK: Clock = { now: () => parseInstant(FIXED_TIME) };

const RIG_YAML = (runtime: "claude-code" | "codex") => `version: "0.2"
name: team
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        agent_ref: "local:agents/impl"
        profile: default
        runtime: ${runtime}
        cwd: ${SEAT_CWD}
    edges: []
edges: []
`;

const TWO_SEAT_SHARED_CWD_RIG_YAML = (runtime: "claude-code" | "codex") => `version: "0.2"
name: team
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        agent_ref: "local:agents/impl"
        profile: default
        runtime: ${runtime}
        cwd: ${SEAT_CWD}
      - id: qa
        agent_ref: "local:agents/qa"
        profile: default
        runtime: ${runtime}
        cwd: ${SEAT_CWD}
    edges: []
edges: []
`;

const IMPL_AGENT_YAML = `name: impl
version: "1.0.0"
imports:
  - ref: shipped:agents/shared
resources:
  skills:
    - id: alpha
      path: skills/alpha
profiles:
  default:
    uses:
      skills: [alpha, shared:rig-graph]
startup:
  files:
    - path: guidance/role.md
      delivery_hint: guidance_merge
      required: true
  actions: []
`;

const QA_AGENT_YAML = `name: qa
version: "1.0.0"
resources:
  skills:
    - id: beta
      path: skills/beta
profiles:
  default:
    uses:
      skills: [beta]
startup:
  files:
    - path: guidance/role.md
      delivery_hint: guidance_merge
      required: true
  actions: []
`;

const CATALOG_ONLY_AGENT_YAML = `name: impl
version: "1.0.0"
profiles:
  default:
    uses:
      skills: [catalog-managed]
startup:
  files:
    - path: guidance/role.md
      delivery_hint: guidance_merge
      required: true
  actions: []
`;

const PLUGIN_ONLY_AGENT_YAML = `name: impl
version: "1.0.0"
resources:
  plugins:
    - id: core
      source:
        kind: local
        path: plugins/core
profiles:
  default:
    uses:
      plugins: [core]
startup:
  files:
    - path: guidance/role.md
      delivery_hint: guidance_merge
      required: true
  actions: []
`;

const SHARED_AGENT_YAML = `name: shared
version: "1.0.0"
resources:
  skills:
    - id: rig-graph
      path: skills/rig-graph
exports:
  skills:
    - rig-graph
profiles:
  default:
    uses: {}
startup:
  files: []
  actions: []
`;

const SKILL_MD = (name: string) => `---\nname: ${name}\ndescription: Fixture skill ${name}\n---\nBody for ${name}.\n`;

function createMemoryFiles(files: Record<string, string>) {
  const normalized: Map<string, string> = new Map();
  const dirs: Set<string> = new Set(["/"]);
  for (const [rawPath, content] of Object.entries(files)) {
    const abs = nodePath.resolve(rawPath);
    normalized.set(abs, content);
    let dir = nodePath.dirname(abs);
    while (dir && !dirs.has(dir)) {
      dirs.add(dir);
      const parent = nodePath.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  const statOf = (p: string): TreeStat => {
    const abs = nodePath.resolve(p);
    if (normalized.has(abs)) return { isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false, mode: 0o644 };
    if (dirs.has(abs)) return { isSymbolicLink: () => false, isFile: () => false, isDirectory: () => true, mode: 0o755 };
    const err = new Error(`ENOENT: ${abs}`) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  };
  let nextFd = 1;
  const openedFds: Map<number, { abs: string; buf: Buffer; pos: number; ino: number }> = new Map();
  const inoOf = (abs: string): number => [...normalized.keys()].indexOf(abs) + 1;
  const guardedRead: GuardedReadOps = {
    realpath: (p) => {
      const abs = nodePath.resolve(p);
      if (!normalized.has(abs) && !dirs.has(abs)) {
        throw Object.assign(new Error(`ENOENT: ${abs}`), { code: "ENOENT" });
      }
      return abs;
    },
    openNoFollow: (p) => {
      const abs = nodePath.resolve(p);
      const content = normalized.get(abs);
      if (content === undefined) {
        throw Object.assign(new Error(`ENOENT: ${abs}`), { code: "ENOENT" });
      }
      const fd = nextFd++;
      openedFds.set(fd, { abs, buf: Buffer.from(content, "utf-8"), pos: 0, ino: inoOf(abs) });
      return fd;
    },
    fstat: (fd) => {
      const h = openedFds.get(fd);
      if (!h) throw Object.assign(new Error(`EBADF: ${String(fd)}`), { code: "EBADF" });
      return { isFile: true, nlink: 1, uid: 1000, mode: 0o644, size: h.buf.length, dev: 1, ino: h.ino };
    },
    read: (fd, target, offset, length) => {
      const h = openedFds.get(fd);
      if (!h) throw Object.assign(new Error(`EBADF: ${String(fd)}`), { code: "EBADF" });
      const remaining = h.buf.length - h.pos;
      if (remaining <= 0) return 0;
      const n = Math.min(length, remaining);
      h.buf.copy(target, offset, h.pos, h.pos + n);
      h.pos += n;
      return n;
    },
    close: (fd) => { openedFds.delete(fd); },
    pathIdentity: (p) => {
      const abs = nodePath.resolve(p);
      if (!normalized.has(abs)) throw Object.assign(new Error(`ENOENT: ${abs}`), { code: "ENOENT" });
      return { dev: 1, ino: inoOf(abs) };
    },
  };
  const fsOps: GuardedRigSpecFsOps = {
    exists: (p) => {
      const abs = nodePath.resolve(p);
      return normalized.has(abs) || dirs.has(abs);
    },
    readFile: (p) => {
      const abs = nodePath.resolve(p);
      const content = normalized.get(abs);
      if (content === undefined) throw new Error(`ENOENT: ${abs}`);
      return content;
    },
    realpath: (p) => {
      const abs = nodePath.resolve(p);
      if (!normalized.has(abs) && !dirs.has(abs)) throw new Error(`ENOENT: ${abs}`);
      return abs;
    },
    readPersonaFile: (p) => {
      const abs = nodePath.resolve(p);
      const content = normalized.get(abs);
      if (content === undefined) throw new Error(`ENOENT: ${abs}`);
      return content;
    },
    shippedSpecsRoot: SHIPPED_ROOT,
    agentsReleaseRoot: "/virtual/agents-release",
    guardedRead,
  };
  const pathJudgeIo: PathJudgeIo = {
    lstat: (p) => ({ ...statOf(p), uid: 1000, dev: 1, ino: 1, nlink: 1 }),
    stat: (p) => ({ ...statOf(p), uid: 1000, dev: 1, ino: 1, nlink: 1 }),
    realpath: (p) => fsOps.realpath(p),
    resolve: (p) => {
      const abs = nodePath.resolve(p);
      if (normalized.has(abs) || dirs.has(abs)) return { kind: "read", value: abs };
      return { kind: "unreadable", message: `ENOENT: ${abs}`, absent: true, code: "ENOENT" };
    },
    uid: () => 1000,
    tempRoots: () => [],
    exists: (p) => fsOps.exists(p),
    isExecutable: () => false,
    readBytes: (p) => Buffer.from(fsOps.readFile(p), "utf-8"),
    guardedRead,
  };
  const specSourceTrust: SpecSourceTrust = {
    files: {
      realpath: (p) => fsOps.realpath(p),
      readText: (p) => fsOps.readFile(p),
      read: (p) => {
        const abs = nodePath.resolve(p);
        const content = normalized.get(abs);
        if (content === undefined) return { kind: "absent" };
        return { kind: "read", resolvedPath: abs, text: content };
      },
    },
    roots: () => ["/virtual/rigs"],
    io: pathJudgeIo,
  };
  const catalogTreeReads: CatalogTreeReads = {
    kindOfEntry: (p) => {
      const abs = nodePath.resolve(p);
      if (dirs.has(abs)) return { kind: "directory" };
      if (normalized.has(abs)) return { kind: "other" };
      return { kind: "absent" };
    },
    kindFollowingLinks: (p) => {
      const abs = nodePath.resolve(p);
      if (dirs.has(abs)) return { kind: "directory" };
      if (normalized.has(abs)) return { kind: "other" };
      return { kind: "absent" };
    },
    realpath: (p) => fsOps.realpath(p),
    hasEntry: (p) => fsOps.exists(p),
    pathExists: (p) => fsOps.exists(p),
    lstat: statOf,
    readEntries: (dir) => {
      const abs = nodePath.resolve(dir);
      const names: Set<string> = new Set();
      for (const p of [...normalized.keys(), ...dirs.values()]) {
        if (p !== abs && nodePath.dirname(p) === abs) names.add(nodePath.basename(p));
      }
      return [...names].sort().map((name) => {
        const child = nodePath.join(abs, name);
        const isDir = dirs.has(child);
        const isFile = normalized.has(child);
        return {
          name,
          isDirectory: () => isDir,
          isFile: () => isFile,
          isSymbolicLink: () => false,
        };
      });
    },
    readText: (p) => fsOps.readFile(p),
    readBytes: (p) => Buffer.from(fsOps.readFile(p), "utf-8"),
  };
  const catalogGitReads: CatalogRepositoryReads = {
    gitDirectories: () => ({ kind: "not_repository", reason: "in-memory fixture" }),
    repositoryRoot: () => null,
    changedPaths: () => [],
    headRevision: () => { throw new Error("no git repo"); },
    committedText: () => null,
    isIgnored: () => false,
    isTracked: () => false,
  };
  return { fsOps, specSourceTrust, catalogTreeReads, catalogGitReads, guardedRead, pathJudgeIo };
}

function buildInMemoryApp(
  files: Record<string, string>,
  runtimeSkillsFolder: RuntimeSkillsFolderPort,
  opts?: { clock?: Clock; skillsRoot?: string; catalogGitReads?: CatalogRepositoryReads },
) {
  const mem = createMemoryFiles(files);
  const clock = opts?.clock ?? FIXED_CLOCK;
  const host = fixedHostEnvironment({ homeDir: "/virtual/home", openrigHome: "/virtual/home/.openrig" });
  const db = createFullTestDb();
  const composedRigRepo = composeRigRepository(db);
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const tmuxAdapter = mockTmuxAdapter();
  const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  const nodeLauncher = composeNodeLauncher(composedRigRepo, {
    cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry),
    launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES,
    codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords,
    eventBus, tmuxAdapter, db,
  });
  const startupOrchestrator = composeStartupOrchestrator(composedRigRepo, {
    clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db,
    launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db),
    seatInventoryFacts: testSeatInventoryFacts(db),
    nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
    seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db),
    host, guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db),
    sessionRecords: sessionRegistry.sessionRecords, eventBus,
    tmuxAdapter, sleep: () => Promise.resolve(undefined),
  });
  const podInstantiator = podRigInstantiatorOverSqlite(withSeatEffortReads({
    env: {}, host, specSourceTrust: mem.specSourceTrust,
    db, inventory: inventoryOver(db), composedRigRepo, podRepo: new SqlitePodRepository(db),
    sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus,
    nodeLauncher, startupOrchestrator, fsOps: mem.fsOps, adapters: {}, tmuxAdapter,
    onboardingEnabledResolver: () => false,
    catalogPathJudgeIo: opts?.skillsRoot ? mem.pathJudgeIo : UNJUDGED_CATALOG_ROOT, skillsRootResolver: () => opts?.skillsRoot ?? "/virtual/no-catalog",
    catalogGitReads: opts?.catalogGitReads ?? mem.catalogGitReads, catalogTreeReads: mem.catalogTreeReads,
  }));
  const setup = createTestApp(db, {
    appDeps: { podInstantiator, runtimeSkillsFolder, seatSkillsClock: clock },
  });
  return { db, setup, podInstantiator };
}

function fakeProjectionFileOps(files: Record<string, string>): ProjectionFileOps {
  const normalized: Map<string, Buffer> = new Map();
  for (const [raw, text] of Object.entries(files)) normalized.set(nodePath.resolve(raw), Buffer.from(text, "utf-8"));
  let nextFd = 1;
  const opened: Map<number, { buf: Buffer; pos: number }> = new Map();
  return stubOf<ProjectionFileOps>({
    openNoFollow: (p: string) => {
      const buf = normalized.get(nodePath.resolve(p));
      if (!buf) return { opened: false as const, reason: "absent" as const };
      const fd = nextFd++;
      opened.set(fd, { buf, pos: 0 });
      return { opened: true as const, fd };
    },
    fstat: (fd: number) => {
      const handle = opened.get(fd);
      if (!handle) throw new Error(`EBADF: ${String(fd)}`);
      return { isFile: true, nlink: 1, uid: 1000, mode: 0o644, size: handle.buf.length };
    },
    read: (fd: number, target: Uint8Array, offset: number, length: number) => {
      const handle = opened.get(fd);
      if (!handle) throw new Error(`EBADF: ${String(fd)}`);
      const remaining = handle.buf.length - handle.pos;
      if (remaining <= 0) return 0;
      const n = Math.min(length, remaining);
      handle.buf.copy(target, offset, handle.pos, handle.pos + n);
      handle.pos += n;
      return n;
    },
    close: (fd: number) => { opened.delete(fd); },
    nameAt: (p: string) => (normalized.has(nodePath.resolve(p)) ? "not_link" as const : "absent" as const),
    realpath: (p: string) => {
      const abs = nodePath.resolve(p);
      return normalized.has(abs) ? { resolved: true as const, path: abs } : { resolved: false as const, reason: "absent" as const };
    },
    currentUid: () => 1000,
    entryAt: (p: string) => {
      const abs = nodePath.resolve(p);
      if (normalized.has(abs)) return { kind: "file" as const, dev: 1, ino: 1, uid: 1000, mode: 0o644 };
      return null;
    },
  });
}

describe("workspaces-9a3bx: pure domain comparison, inspection, and merge", () => {
  it("recognizes claude-code and codex as skill-folder runtimes and excludes others", () => {
    expect(isSkillDriftRuntime("claude-code")).toBe(true);
    expect(isSkillDriftRuntime("codex")).toBe(true);
    expect(isSkillDriftRuntime("pi")).toBe(false);
    expect(isSkillDriftRuntime("agy")).toBe(false);
    expect(isSkillDriftRuntime("terminal")).toBe(false);
    expect(isSkillDriftRuntime(null)).toBe(false);
    expect(isSkillDriftRuntime(undefined)).toBe(false);
  });

  it("compares expected non-catalog persona skills against installed folder skills while excluding catalog-managed skills from extra", () => {
    expect(compareSeatPersonaSkills({
      expected: ["shared:rig-graph", "alpha"],
      installed: ["openrig-user", "alpha"],
      catalogManaged: ["openrig-user"],
    })).toEqual({ extra: [], missing: ["shared:rig-graph"] });

    expect(compareSeatPersonaSkills({
      expected: ["alpha", "shared:rig-graph"],
      installed: ["openrig-user", "shared:rig-graph", "alpha"],
      catalogManaged: ["openrig-user"],
    })).toBeNull();

    expect(compareSeatPersonaSkills({
      expected: ["shared:rig-graph"],
      installed: ["z-stale", "openrig-user", "shared:rig-graph", "a-stale"],
      catalogManaged: ["openrig-user"],
    })).toEqual({ extra: ["a-stale", "z-stale"], missing: [] });

    expect(compareSeatPersonaSkills({
      expected: ["z-skill", "a-skill"],
      installed: ["x-extra", "b-extra"],
      catalogManaged: [],
    })).toEqual({ extra: ["b-extra", "x-extra"], missing: ["a-skill", "z-skill"] });

    expect(compareSeatPersonaSkills({
      expected: ["shared:rig-graph"],
      installed: ["sibling-skill"],
      catalogManaged: [],
      suppressExtra: true,
    })).toEqual({ extra: [], missing: ["shared:rig-graph"] });
  });

  it("orchestrates outbound ports in inspectLiveSeatPersonaSkills without reading disk directly", () => {
    const readExpectedPersonaSkills = vi.fn<SeatExpectedPersonaSkillsPort["readExpectedPersonaSkills"]>();
    const readSkillsFolder = vi.fn<RuntimeSkillsFolderPort["readSkillsFolder"]>();
    const expectedSkills: SeatExpectedPersonaSkillsPort = { readExpectedPersonaSkills };
    const skillsFolder: RuntimeSkillsFolderPort = { readSkillsFolder };
    const seat = { rigId: mintRigId("R1"), nodeId: mintNodeId("N1"), runtime: "pi", cwd: SEAT_CWD };

    // Unsupported runtime or null cwd does not invoke ports.
    expect(inspectLiveSeatPersonaSkills(seat, { expectedSkills, skillsFolder, clock: FIXED_CLOCK })).toEqual({ kind: "not_applicable" });
    expect(inspectLiveSeatPersonaSkills({ ...seat, runtime: "claude-code", cwd: null }, { expectedSkills, skillsFolder, clock: FIXED_CLOCK })).toEqual({ kind: "not_applicable" });
    expect(readExpectedPersonaSkills).not.toHaveBeenCalled();
    expect(readSkillsFolder).not.toHaveBeenCalled();

    // Expected not_applicable short-circuits before reading folder.
    readExpectedPersonaSkills.mockReturnValueOnce({ kind: "not_applicable" });
    expect(inspectLiveSeatPersonaSkills({ ...seat, runtime: "codex" }, { expectedSkills, skillsFolder, clock: FIXED_CLOCK })).toEqual({ kind: "not_applicable" });
    expect(readSkillsFolder).not.toHaveBeenCalled();

    // Expected unchecked returns unchecked with injected clock timestamp.
    readExpectedPersonaSkills.mockReturnValueOnce({ kind: "unchecked", specSource: SPEC_PATH, reason: "spec untrusted" });
    expect(inspectLiveSeatPersonaSkills({ ...seat, runtime: "claude-code" }, { expectedSkills, skillsFolder, clock: FIXED_CLOCK })).toEqual({
      kind: "unchecked", specSource: SPEC_PATH, reason: "spec untrusted", observedAt: FIXED_TIME,
    });

    // Unreadable folder returns unchecked (fail closed).
    readExpectedPersonaSkills.mockReturnValueOnce({
      kind: "ok", specSource: SPEC_PATH, personaSkills: ["shared:rig-graph"], catalogSkills: [], siblingPersonaSkills: [],
    });
    readSkillsFolder.mockReturnValueOnce({ kind: "unreadable", reason: "EACCES" });
    expect(inspectLiveSeatPersonaSkills({ ...seat, runtime: "codex" }, { expectedSkills, skillsFolder, clock: FIXED_CLOCK })).toEqual({
      kind: "unchecked", specSource: SPEC_PATH, reason: "EACCES", observedAt: FIXED_TIME,
    });
  });

  it("merges recorded replay drift with live persona drift without losing either side", () => {
    const fix = `rig seat launch 'dev.impl@team' --fresh --stop --reason "<why>"`;
    const recordedDrift: SeatSkillDriftStatus = {
      state: "drift", extra: ["gamma"], missing: ["beta"],
      specSource: SPEC_PATH, startupSource: "stored", fix, observedAt: "2025-03-01T00:00:00.000Z",
    };
    const recordedUnchecked: SeatSkillDriftStatus = {
      state: "unchecked", reason: "operator edit", extra: [], missing: [],
      specSource: SPEC_PATH, startupSource: "stored", fix, observedAt: "2025-03-01T00:00:00.000Z",
    };
    const liveDrift = {
      kind: "drift" as const,
      drift: { extra: ["stale"], missing: ["shared:rig-graph"] },
      specSource: SPEC_PATH,
      observedAt: FIXED_TIME,
    };
    const liveUnchecked = { kind: "unchecked" as const, specSource: SPEC_PATH, reason: "folder unreadable", observedAt: FIXED_TIME };

    expect(mergeSeatSkillDrift(recordedDrift, { kind: "in_line" }, fix)).toBe(recordedDrift);
    expect(mergeSeatSkillDrift(null, { kind: "in_line" }, fix)).toBeNull();
    expect(mergeSeatSkillDrift(null, liveDrift, fix)).toEqual({
      state: "drift", extra: ["stale"], missing: ["shared:rig-graph"],
      specSource: SPEC_PATH, startupSource: "live", fix, observedAt: FIXED_TIME,
    });
    expect(mergeSeatSkillDrift(recordedDrift, liveDrift, fix)).toEqual({
      ...recordedDrift, extra: ["gamma", "stale"], missing: ["beta", "shared:rig-graph"],
    });
    expect(mergeSeatSkillDrift(recordedUnchecked, liveDrift, fix)).toEqual({
      state: "drift", reason: "operator edit", extra: ["stale"], missing: ["shared:rig-graph"],
      specSource: SPEC_PATH, startupSource: "stored", fix, observedAt: "2025-03-01T00:00:00.000Z",
    });
    expect(mergeSeatSkillDrift(null, liveUnchecked, fix)).toEqual({
      state: "unchecked", reason: "folder unreadable", extra: [], missing: [],
      specSource: SPEC_PATH, startupSource: "live", fix, observedAt: FIXED_TIME,
    });
    expect(mergeSeatSkillDrift(recordedDrift, liveUnchecked, fix)).toBe(recordedDrift);
  });
});

describe("workspaces-9a3bx: nodeRuntimeSkillsFolder adapter over fake filesystem", () => {
  const enoent = (p: string): NodeJS.ErrnoException => Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
  const eacces = (p: string): NodeJS.ErrnoException => Object.assign(new Error(`EACCES: ${p}`), { code: "EACCES" });

  it.each([
    ["claude-code", `${SEAT_CWD}/.claude/skills`, `${SEAT_CWD}/.openrig/skill-loadouts/claude-code.json`],
    ["codex", `${SEAT_CWD}/.agents/skills`, `${SEAT_CWD}/.openrig/skill-loadouts/codex.json`],
  ] as const)("reads %s runtime skills folder (only dirs with SKILL.md) and S04 ownership manifest", (runtime, skillsDir, manifestPath) => {
    const manifest = JSON.stringify({
      schema: "openrig.skill-loadout/v1",
      runtime,
      targetRoot: skillsDir,
      updatedAt: FIXED_TIME,
      topologySelections: {},
      projectSelection: [],
      skills: [{
        id: "openrig-user",
        target: `${skillsDir}/openrig-user`,
        sourceDir: "/catalog/openrig-user",
        sourceRoot: "/catalog",
        revision: "plugin:core@1.0.0",
        digest: "a".repeat(64),
        files: { "SKILL.md": "b".repeat(64) },
        selectedBy: ["topology"],
      }],
    });
    const dirs = new Set([skillsDir, `${skillsDir}/shared:rig-graph`, `${skillsDir}/openrig-user`, `${skillsDir}/empty-dir`, `${skillsDir}/dir-skill-md`]);
    const files = new Set([`${skillsDir}/.DS_Store`, `${skillsDir}/shared:rig-graph/SKILL.md`, `${skillsDir}/openrig-user/SKILL.md`]);
    dirs.add(`${skillsDir}/dir-skill-md/SKILL.md`);
    const fsLike: NodeRuntimeSkillsFsLike = {
      lstatSync: (p) => {
        if (dirs.has(p)) return { isSymbolicLink: () => false, isDirectory: () => true };
        if (files.has(p)) return { isSymbolicLink: () => false, isDirectory: () => false };
        throw enoent(p);
      },
      statSync: (p) => {
        if (dirs.has(p)) return { isDirectory: () => true, isFile: () => false };
        if (files.has(p)) return { isDirectory: () => false, isFile: () => true };
        throw enoent(p);
      },
      readdirSync: (p) => {
        if (p !== skillsDir) throw enoent(p);
        return [".DS_Store", "shared:rig-graph", "empty-dir", "openrig-user", "dir-skill-md"];
      },
    };
    const port = createNodeRuntimeSkillsFolder(fsLike, fakeProjectionFileOps({ [manifestPath]: manifest }));
    expect(port.readSkillsFolder({ runtime, cwd: SEAT_CWD })).toEqual({
      kind: "ok",
      installed: ["openrig-user", "shared:rig-graph"],
      ownedCatalogSkills: ["openrig-user"],
    });
  });

  it("treats an absent runtime skills folder as empty installed list and fails closed on dangling symlink, non-dir, EACCES, or corrupt manifest", () => {
    const skillsDir = `${SEAT_CWD}/.claude/skills`;
    const absentPort = createNodeRuntimeSkillsFolder({
      lstatSync: (p) => { throw enoent(p); },
      statSync: (p) => { throw enoent(p); },
      readdirSync: (p) => { throw enoent(p); },
    }, fakeProjectionFileOps({}));
    expect(absentPort.readSkillsFolder({ runtime: "claude-code", cwd: SEAT_CWD })).toEqual({
      kind: "ok", installed: [], ownedCatalogSkills: [],
    });

    // Dangling symlink at .claude/skills must return unreadable, never empty.
    const danglingPort = createNodeRuntimeSkillsFolder({
      lstatSync: () => ({ isSymbolicLink: () => true, isDirectory: () => false }),
      statSync: (p) => { throw enoent(p); },
      readdirSync: (p) => { throw enoent(p); },
    }, fakeProjectionFileOps({}));
    const danglingRead = danglingPort.readSkillsFolder({ runtime: "claude-code", cwd: SEAT_CWD });
    expect(danglingRead.kind).toBe("unreadable");
    if (danglingRead.kind === "unreadable") expect(danglingRead.reason).toContain(skillsDir);

    // Regular file at .claude/skills must return unreadable.
    const fileAtRootPort = createNodeRuntimeSkillsFolder({
      lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => false }),
      statSync: () => ({ isDirectory: () => false, isFile: () => true }),
      readdirSync: (p) => { throw enoent(p); },
    }, fakeProjectionFileOps({}));
    const fileAtRootRead = fileAtRootPort.readSkillsFolder({ runtime: "claude-code", cwd: SEAT_CWD });
    expect(fileAtRootRead.kind).toBe("unreadable");
    if (fileAtRootRead.kind === "unreadable") expect(fileAtRootRead.reason).toContain("not a directory");

    // EACCES while inspecting a skill entry must return unreadable.
    const eaccesEntryPort = createNodeRuntimeSkillsFolder({
      lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
      statSync: (p) => { throw eacces(p); },
      readdirSync: () => ["shared:rig-graph"],
    }, fakeProjectionFileOps({}));
    const eaccesRead = eaccesEntryPort.readSkillsFolder({ runtime: "claude-code", cwd: SEAT_CWD });
    expect(eaccesRead.kind).toBe("unreadable");
    if (eaccesRead.kind === "unreadable") expect(eaccesRead.reason).toContain("EACCES");

    // Corrupt S04 ownership manifest fails closed.
    const manifestPath = `${SEAT_CWD}/.openrig/skill-loadouts/claude-code.json`;
    const corruptManifestPort = createNodeRuntimeSkillsFolder({
      lstatSync: (p) => { throw enoent(p); },
      statSync: (p) => { throw enoent(p); },
      readdirSync: (p) => { throw enoent(p); },
    }, fakeProjectionFileOps({ [manifestPath]: "{not-json" }));
    const corruptRead = corruptManifestPort.readSkillsFolder({ runtime: "claude-code", cwd: SEAT_CWD });
    expect(corruptRead.kind).toBe("unreadable");
    if (corruptRead.kind === "unreadable") expect(corruptRead.reason).toContain("unreadable");
  });
});

describe.each(["claude-code", "codex"] as const)("workspaces-9a3bx (%s): /api/seat/status live non-catalog persona skill drift", (runtime) => {
  let db: Database.Database | undefined;
  afterEach(() => { db?.close(); db = undefined; });

  const baseFiles = () => ({
    [SPEC_PATH]: RIG_YAML(runtime),
    [`${SPEC_ROOT}/agents/impl/agent.yaml`]: IMPL_AGENT_YAML,
    [`${SPEC_ROOT}/agents/impl/guidance/role.md`]: "# impl\n",
    [`${SPEC_ROOT}/agents/impl/skills/alpha/SKILL.md`]: SKILL_MD("alpha"),
    [`${SHIPPED_ROOT}/agents/shared/agent.yaml`]: SHARED_AGENT_YAML,
    [`${SHIPPED_ROOT}/agents/shared/skills/rig-graph/SKILL.md`]: SKILL_MD("rig-graph"),
  });

  function seedSeat(
    setup: ReturnType<typeof createTestApp>,
    logical: string,
    session: string,
    opts?: { agentRef?: string; cwd?: string },
  ) {
    const rig = setup.rigRepo.listRigs()[0] ?? setup.rigRepo.createRig("team");
    setup.rigRepo.setRigSpecSource(rig.id, SPEC_PATH);
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId(logical), {
      runtime, agentRef: opts?.agentRef ?? "local:agents/impl", profile: "default", cwd: opts?.cwd ?? SEAT_CWD,
    });
    setup.sessionRegistry.registerSession(node.id, mintSessionName(session));
    return { rig, node };
  }

  it("reports missing non-catalog persona skills (alpha, shared:rig-graph) when absent from the runtime skills folder", async () => {
    const calls: { runtime: string; cwd: string }[] = [];
    const folderFake: RuntimeSkillsFolderPort = {
      readSkillsFolder: (input): RuntimeSkillsFolderRead => {
        calls.push(input);
        return { kind: "ok", installed: ["openrig-user"], ownedCatalogSkills: ["openrig-user"] };
      },
    };
    const built = buildInMemoryApp(baseFiles(), folderFake);
    db = built.db;
    seedSeat(built.setup, "dev.impl", "dev-impl@team");

    const response = await built.setup.app.request("/api/seat/status/dev-impl%40team");
    expect(response.status).toBe(200);
    const body = await response.json() as { skills_drift: unknown };
    expect(calls).toEqual([{ runtime, cwd: SEAT_CWD }]);
    expect(body.skills_drift).toEqual({
      state: "drift",
      missing: ["alpha", "shared:rig-graph"],
      extra: [],
      specSource: SPEC_PATH,
      startupSource: "live",
      fix: `rig seat launch 'dev.impl@team' --fresh --stop --reason "<why>"`,
      observedAt: FIXED_TIME,
    });
  });

  it("clears skills_drift to null once every non-catalog persona skill is present on disk (confirming knarr)", async () => {
    const folderFake: RuntimeSkillsFolderPort = {
      readSkillsFolder: () => ({
        kind: "ok",
        installed: ["alpha", "openrig-user", "shared:rig-graph"],
        ownedCatalogSkills: ["openrig-user"],
      }),
    };
    const built = buildInMemoryApp(baseFiles(), folderFake);
    db = built.db;
    seedSeat(built.setup, "dev.impl", "dev-impl@team");

    const response = await built.setup.app.request("/api/seat/status/dev-impl%40team");
    expect(response.status).toBe(200);
    const body = await response.json() as { skills_drift: unknown };
    expect(body.skills_drift).toBeNull();
  });

  it("reports an extra non-persona, non-catalog skill under extra while ignoring catalog-managed skills", async () => {
    const folderFake: RuntimeSkillsFolderPort = {
      readSkillsFolder: () => ({
        kind: "ok",
        installed: ["alpha", "openrig-user", "shared:rig-graph", "stale-local"],
        ownedCatalogSkills: ["openrig-user"],
      }),
    };
    const built = buildInMemoryApp(baseFiles(), folderFake);
    db = built.db;
    seedSeat(built.setup, "dev.impl", "dev-impl@team");

    const response = await built.setup.app.request("/api/seat/status/dev-impl%40team");
    expect(response.status).toBe(200);
    const body = await response.json() as { skills_drift: unknown };
    expect(body.skills_drift).toMatchObject({
      state: "drift",
      missing: [],
      extra: ["stale-local"],
      startupSource: "live",
    });
  });

  it("keeps catalog.yaml managed skills on the existing S04 replay path and excludes them from live non-catalog persona drift", async () => {
    const catalogRoot = "/virtual/catalog";
    const files: Record<string, string> = {
      [SPEC_PATH]: RIG_YAML(runtime),
      [`${SPEC_ROOT}/agents/impl/agent.yaml`]: CATALOG_ONLY_AGENT_YAML,
      [`${SPEC_ROOT}/agents/impl/guidance/role.md`]: "# impl\n",
      [`${catalogRoot}/catalog.yaml`]: "schema: openrig.skill-catalog/v1\nsystem: []\n",
      [`${catalogRoot}/catalog-managed/SKILL.md`]: SKILL_MD("catalog-managed"),
      [`${catalogRoot}/.git/HEAD`]: "ref: refs/heads/main\n",
    };
    const catalogGitReads: CatalogRepositoryReads = {
      gitDirectories: () => ({ kind: "answered", gitDir: `${catalogRoot}/.git`, commonDir: `${catalogRoot}/.git` }),
      repositoryRoot: (dir) => (nodePath.resolve(dir).startsWith(catalogRoot) ? catalogRoot : null),
      changedPaths: () => [],
      headRevision: () => "a".repeat(40),
      committedText: (_repo, _rev, rel) => files[`${catalogRoot}/${rel}`] ?? null,
      isIgnored: () => false,
      isTracked: () => true,
    };
    const folderFake: RuntimeSkillsFolderPort = {
      // Catalog-managed skill absent on disk without a replay drift event: live check must leave it to S04/o9o.30.
      readSkillsFolder: () => ({ kind: "ok", installed: [], ownedCatalogSkills: [] }),
    };
    const built = buildInMemoryApp(files, folderFake, { skillsRoot: catalogRoot, catalogGitReads });
    db = built.db;
    seedSeat(built.setup, "dev.impl", "dev-impl@team");

    const response = await built.setup.app.request("/api/seat/status/dev-impl%40team");
    expect(response.status).toBe(200);
    const body = await response.json() as { skills_drift: unknown };
    expect(body.skills_drift).toBeNull();
  });

  it("keeps catalog-managed (plugin) skills on the existing replay path and does not flag them via live persona drift", async () => {
    const files = {
      [SPEC_PATH]: RIG_YAML(runtime),
      [`${SPEC_ROOT}/agents/impl/agent.yaml`]: PLUGIN_ONLY_AGENT_YAML,
      [`${SPEC_ROOT}/agents/impl/guidance/role.md`]: "# impl\n",
      [`${SPEC_ROOT}/agents/impl/plugins/core/.claude-plugin/plugin.json`]: JSON.stringify({ name: "core", version: "1.0.0" }),
      [`${SPEC_ROOT}/agents/impl/plugins/core/.codex-plugin/plugin.json`]: JSON.stringify({ name: "core", version: "1.0.0" }),
      [`${SPEC_ROOT}/agents/impl/plugins/core/skills/managed-only/SKILL.md`]: SKILL_MD("managed-only"),
    };
    const folderFake: RuntimeSkillsFolderPort = {
      // Catalog-managed skill absent on disk without a replay drift event: live check leaves it to S04/o9o.30.
      readSkillsFolder: () => ({ kind: "ok", installed: [], ownedCatalogSkills: [] }),
    };
    const built = buildInMemoryApp(files, folderFake);
    db = built.db;
    seedSeat(built.setup, "dev.impl", "dev-impl@team");

    const response = await built.setup.app.request("/api/seat/status/dev-impl%40team");
    expect(response.status).toBe(200);
    const body = await response.json() as { skills_drift: unknown };
    expect(body.skills_drift).toBeNull();
  });

  it("does not misreport a sibling seat's persona skill as extra when two seats share one cwd, while still catching an orphan skill", async () => {
    const files = {
      ...baseFiles(),
      [SPEC_PATH]: TWO_SEAT_SHARED_CWD_RIG_YAML(runtime),
      [`${SPEC_ROOT}/agents/qa/agent.yaml`]: QA_AGENT_YAML,
      [`${SPEC_ROOT}/agents/qa/guidance/role.md`]: "# qa\n",
      [`${SPEC_ROOT}/agents/qa/skills/beta/SKILL.md`]: SKILL_MD("beta"),
    };
    let installed = ["alpha", "beta", "shared:rig-graph"];
    const folderFake: RuntimeSkillsFolderPort = {
      readSkillsFolder: () => ({ kind: "ok", installed, ownedCatalogSkills: [] }),
    };
    const built = buildInMemoryApp(files, folderFake);
    db = built.db;
    seedSeat(built.setup, "dev.impl", "dev-impl@team", { agentRef: "local:agents/impl" });
    seedSeat(built.setup, "dev.qa", "dev-qa@team", { agentRef: "local:agents/qa" });

    const clean = await built.setup.app.request("/api/seat/status/dev-impl%40team");
    expect((await clean.json() as { skills_drift: unknown }).skills_drift).toBeNull();

    installed = ["alpha", "beta", "shared:rig-graph", "orphan-skill"];
    const withOrphan = await built.setup.app.request("/api/seat/status/dev-impl%40team");
    expect((await withOrphan.json() as { skills_drift: unknown }).skills_drift).toMatchObject({
      state: "drift",
      missing: [],
      extra: ["orphan-skill"],
      startupSource: "live",
    });
  });

  it("unions live missing persona skills with an existing stored-replay catalog drift event", async () => {
    const folderFake: RuntimeSkillsFolderPort = {
      readSkillsFolder: () => ({ kind: "ok", installed: ["alpha"], ownedCatalogSkills: ["gamma"] }),
    };
    const built = buildInMemoryApp(baseFiles(), folderFake);
    db = built.db;
    const { rig, node } = seedSeat(built.setup, "dev.impl", "dev-impl@team");
    built.setup.eventBus.emit({
      type: "seat.skills_drift_observed",
      rigId: rig.id,
      nodeId: node.id,
      logicalId: mintLogicalId("dev.impl"),
      sessionName: "dev-impl@team",
      specSource: SPEC_PATH,
      startupSource: "stored",
      extra: ["gamma"],
      missing: ["beta"],
      fix: `rig seat launch 'dev.impl@team' --fresh --stop --reason "<why>"`,
    });

    const response = await built.setup.app.request("/api/seat/status/dev-impl%40team");
    expect(response.status).toBe(200);
    const body = await response.json() as { skills_drift: unknown };
    expect(body.skills_drift).toMatchObject({
      state: "drift",
      extra: ["gamma"],
      missing: ["beta", "shared:rig-graph"],
      startupSource: "stored",
    });
  });

  it("reports unchecked when the runtime skills folder cannot be read (fail closed)", async () => {
    const folderFake: RuntimeSkillsFolderPort = {
      readSkillsFolder: () => ({ kind: "unreadable", reason: "permission denied on skills dir" }),
    };
    const built = buildInMemoryApp(baseFiles(), folderFake);
    db = built.db;
    seedSeat(built.setup, "dev.impl", "dev-impl@team");

    const response = await built.setup.app.request("/api/seat/status/dev-impl%40team");
    expect(response.status).toBe(200);
    const body = await response.json() as { skills_drift: unknown };
    expect(body.skills_drift).toEqual({
      state: "unchecked",
      reason: "permission denied on skills dir",
      extra: [],
      missing: [],
      specSource: SPEC_PATH,
      startupSource: "live",
      fix: `rig seat launch 'dev.impl@team' --fresh --stop --reason "<why>"`,
      observedAt: FIXED_TIME,
    });
  });
});
