import { clockReading } from "./helpers/clock-reading.js";
import { systemClock } from "../src/adapters/system-clock.js";
// workspaces-ca02.3: every domain site below used to read a port that threw, and compared the platform's error code itself
// (ENOENT, ENOTDIR) to tell "nothing is there" from "could not be read". The port now answers in the domain's words and the
// node adapter does the mapping (adapters/node-file-io.ts). Each row drives a site through its public entry with a fake
// port that answers in those words; the old member of a widened port throws a "missing" error that carries NO errno code,
// so a domain that still compared codes would refuse where the port said "absent".
import { describe, expect, it } from "vitest";
import { diagnoseRuntimePosture, observeClaudePermission, type PermissionDriftFs } from "../src/domain/permission-drift.js";
import { readCodexAuthMetadata } from "../src/domain/provider/codex-auth-reader.js";
import { collectClaudeSignalsFromProviderUsageDirectory } from "../src/domain/provider/claude-usage-reader.js";
import { parseInstant } from "../src/domain/time-values.js";
import type { ClaudeUsageFiles, CodexAuthFiles } from "../src/domain/provider/provider-files.js";
import { deriveRole, type CurrentWorkFiles } from "../src/domain/current-work.js";
import type { SavedStartupContexts } from "../src/domain/saved-startup-contexts.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { ChannelCoverageStore, DeadLetterStore, type StateFsOps } from "../src/domain/gateway/slack/state-store.js";
import { connectionsProjection, type ConnectionAuditLog, type ConnectionConfigurationRead } from "../src/domain/gateway/connections-projection.js";
import { SimulatorLifecycle, type SimulatorClaimFiles, type SimulatorLifecycleDeps } from "../src/domain/simulator-lifecycle.js";
import { catalogRootVerdict } from "../src/domain/skill/skill-catalog.js";
import type { PathJudgeIo } from "../src/domain/provider/codex/codex-mcp-servers.js";
import { BootstrapOrchestrator, type BootstrapSpecFile } from "../src/domain/bootstrap-orchestrator.js";
import type { ReadResult } from "../src/domain/files/files-ports.js";
import { readSpecSource, readSpecSourceWith } from "../src/domain/recorded-spec-source-judge.js";
import type { GuardedReadOps } from "../src/domain/credential-file.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { bootstrapOrchestratorDeps, refusingBundleInstallFacts } from "./helpers/bootstrap-orchestrator-deps.js";

/** What a pre-ca02.3 port threw for a missing file in a fake: a message, and no errno code. */
const codeless = (): never => { throw new Error("missing"); };
const absent = <T>(): ReadResult<T> => ({ kind: "unreadable", absent: true, message: "nothing there" });
const refused = <T>(code?: string): ReadResult<T> => ({ kind: "unreadable", absent: false, message: "denied", ...(code ? { code } : {}) });

describe("permission drift reads the settings file in the domain's words", () => {
  const cwd = "/tmp/ca023-project";
  const diagnose = (readFile: PermissionDriftFs["readFile"]) => diagnoseRuntimePosture({
    runtime: "claude-code", cwd, applied: observeClaudePermission("--permission-mode acceptEdits"),
    fs: { readFile, cwdReadable: () => true, commandAvailable: () => true, claudePermissionModes: () => ["acceptEdits", "manual"] },
    clock: systemClock,
  });
  it("absent is settings_missing", () => {
    expect(diagnose(() => absent()).configuration).toMatchObject({ comparison: "unknown", reason: "settings_missing" });
  });
  it("a refusal with no code, or an unknown code, is settings_unreadable", () => {
    expect(diagnose(() => refused()).configuration).toMatchObject({ comparison: "unknown", reason: "settings_unreadable" });
    expect(diagnose(() => refused("EWHATEVER")).configuration).toMatchObject({ comparison: "unknown", reason: "settings_unreadable" });
  });
});

describe("codex auth metadata reads the registry and profiles in the domain's words", () => {
  const read = (files: CodexAuthFiles) => readCodexAuthMetadata(files, { CODEX_HOME: "/codex" });
  it("absent is status absent for both", () => {
    const r = read({ listProfileNames: () => absent(), readSeatRegistry: () => absent() });
    expect(r.profilesRead).toEqual({ status: "absent" });
    expect(r.registry).toEqual({ status: "absent", malformedRows: 0 });
  });
  it("a refusal names its code, and 'unknown' when it has none", () => {
    const r = read({ listProfileNames: () => refused(), readSeatRegistry: () => refused("EIO") });
    expect(r.profilesRead).toEqual({ status: "unreadable", code: "unknown" });
    expect(r.registry).toEqual({ status: "unreadable", code: "EIO", malformedRows: 0 });
  });
});

describe("the Claude usage cache reads a seat's sidecar in the domain's words", () => {
  const data = JSON.stringify({ seatSession: "a@rig", accountKind: "subscription", asOf: "2026-01-01T00:00:00Z", rateLimits: { five_hour: { usedPercent: 23, resetsAt: "2026-01-01T02:00:00Z" } } });
  const files = (canonical: () => ReadResult<string>): ClaudeUsageFiles => ({
    list: (dir) => (dir === "/legacy" ? ["a@rig.json"] : []),
    read: (path) => (path.startsWith("/legacy/") ? data : codeless()),
    readResult: (path) => (path.startsWith("/legacy/") ? { kind: "read", value: data } : canonical()),
  });
  it("an absent canonical sidecar falls back to the legacy directory", () => {
    const signals = collectClaudeSignalsFromProviderUsageDirectory(files(() => absent()), "/cache", { now: () => parseInstant("2026-01-01T00:00:00.000Z") }, "/legacy");
    expect(signals.find((s) => s.seatSession === "a@rig")?.usedPercent).toBe(23);
  });
  it("an unreadable canonical sidecar does not fall back", () => {
    const signals = collectClaudeSignalsFromProviderUsageDirectory(files(() => refused("EACCES")), "/cache", { now: () => parseInstant("2026-01-01T00:00:00.000Z") }, "/legacy");
    expect(signals.find((s) => s.seatSession === "a@rig")?.usedPercent).toBeUndefined();
  });
});

describe("a seat's role files are judged in the domain's words", () => {
  const NODE = mintNodeId("node-1");
  const contexts: SavedStartupContexts = stubOf<SavedStartupContexts>({
    resolvedFilesOf: () => ({ entries: [{ orientation: "role", path: "role.md", absolutePath: "/w/role.md", ownerRoot: "/w" }], recordedAt: null, recordedAtText: "t" }),
  });
  const files = (fileAt: CurrentWorkFiles["fileAt"]): Pick<CurrentWorkFiles, "isFile" | "fileAt"> => ({ isFile: codeless, fileAt });
  it("absent is missing", () => {
    expect(deriveRole(contexts, NODE, files(() => "absent"))).toMatchObject({ state: "missing", files: [{ state: "missing" }] });
  });
  it("a regular file is present, something else is missing", () => {
    expect(deriveRole(contexts, NODE, files(() => "file"))).toMatchObject({ state: "present" });
    expect(deriveRole(contexts, NODE, files(() => "not_file"))).toMatchObject({ state: "missing" });
  });
  it("any other failure is unknown", () => {
    expect(deriveRole(contexts, NODE, files(() => { throw new Error("denied"); }))).toMatchObject({ state: "unknown", files: [{ state: "unknown" }] });
  });
});

describe("the Slack state stores read their files in the domain's words", () => {
  const memory = (ifPresent: (p: string, files: Map<string, string>) => string | null) => {
    const files: Map<string, string> = new Map();
    const fsops: StateFsOps = {
      readFileSync: codeless, readFileIfPresent: (p) => ifPresent(p, files),
      appendFileSync: (p, d) => { files.set(p, (files.get(p) ?? "") + d); }, writeFileSync: (p, d) => { files.set(p, d); },
      rename: (from, to) => { files.set(to, files.get(from) ?? ""); files.delete(from); }, mkdirp: () => { return; },
    };
    return { files, fsops };
  };
  it("an absent coverage store, seen log and receipts log seed a channel from its adoption time", () => {
    const m = memory((p, files) => files.get(p) ?? null);
    const coverage = new ChannelCoverageStore("/s/coverage", m.fsops).initialize("C1", "1000.000000", "/s/seen", "/s/receipts");
    expect(coverage).toEqual({ coverageStart: "1000.000000", coveredThrough: "1000.000000", seedBasis: "feature-adoption" });
  });
  it("an unreadable coverage store is never replaced by a new floor", () => {
    const m = memory(() => { throw new Error("denied"); });
    expect(() => new ChannelCoverageStore("/s/coverage", m.fsops).initialize("C1", "1000.000000", "/s/seen", "/s/receipts")).toThrow("denied");
    expect(m.files.size).toBe(0);
  });
  it("an absent dead-letter file is an empty list; an unreadable one names its reason", () => {
    expect(new DeadLetterStore("/s/dead", memory(() => null).fsops, clockReading(() => new Date())).readResult()).toEqual({ ok: true, entries: [] });
    expect(new DeadLetterStore("/s/dead", memory(() => { throw new Error("denied"); }).fsops, clockReading(() => new Date())).readResult()).toEqual({ ok: false, reason: "denied" });
  });
});

describe("the connections projection reads the audit log in the domain's words", () => {
  const read: ConnectionConfigurationRead = {
    cfg: null, configPath: "/h/slack.yaml", configState: "missing", sourceState: "missing", fields: [], bot: null, app: null,
    secretsAvailable: false, text: (value: unknown) => (typeof value === "string" ? value : null),
  };
  const project = (audit: ConnectionAuditLog) => connectionsProjection(audit, stubOf({}), stubOf({}), stubOf({}), {}, "/h", null, undefined, read, { pid: 4321, now: () => Date.parse("2001-02-03T00:00:00.000Z") });
  it("reports the supplied daemon identity and observation time", () => {
    const projection = connectionsProjection({ open: () => null }, stubOf({}), stubOf({}), stubOf({}), {}, "/h", null, undefined, read, { pid: 4321, now: () => Date.parse("2001-02-03T00:00:00.000Z") });
    expect(projection.pid).toBe(4321);
    expect(projection.observedAt).toBe("2001-02-03T00:00:00.000Z");
  });
  it("no audit log is unverified", () => {
    expect(project({ open: () => null }).verification).toEqual({ state: "unverified", at: null, actor: null });
  });
  it("a log that cannot be opened is indeterminate", () => {
    expect(project({ open: () => { throw new Error("denied"); } }).verification).toEqual({ state: "indeterminate", at: null, actor: null });
  });
});

describe("the simulator claim folders are read in the domain's words", () => {
  const UDID = "11111111-2222-3333-4444-555555555555";
  const lifecycle = (claimFiles: SimulatorClaimFiles, log: string[] = []) => new SimulatorLifecycle(stubOf<SimulatorLifecycleDeps>({ clock: systemClock,
    records: stubOf<SimulatorLifecycleDeps["records"]>({}), eventBus: stubOf<SimulatorLifecycleDeps["eventBus"]>({}), claimFiles, claimDirs: () => ["/claims"], platform: "darwin", log: (line) => { log.push(line); },
  }));
  const files = (over: Partial<SimulatorClaimFiles>): SimulatorClaimFiles => ({
    readdir: () => ({ kind: "read", value: ["held"] }),
    statFile: () => ({ kind: "read", value: { isFile: true, size: 40 } }),
    readText: () => ({ kind: "read", value: UDID }),
    ...over,
  });
  it("an absent claim folder claims nothing, said once", () => {
    const log: string[] = [];
    expect(lifecycle(files({ readdir: () => absent() }), log).claimedUdids()).toEqual([]);
    expect(log.filter((l) => l.includes("claim dir does not exist"))).toHaveLength(1);
  });
  it("an entry that vanished between listing and reading claims nothing", () => {
    expect(lifecycle(files({ statFile: () => absent() })).claimedUdids()).toEqual([]);
    expect(lifecycle(files({ readText: () => absent() })).claimedUdids()).toEqual([]);
  });
  it("any other failure makes the claims unreadable", () => {
    expect(lifecycle(files({ readdir: () => refused("EACCES") })).claimedUdids()).toBeNull();
    expect(lifecycle(files({ statFile: () => refused() })).claimedUdids()).toBeNull();
    expect(lifecycle(files({ readText: () => refused("EWHATEVER") })).claimedUdids()).toBeNull();
  });
  it("a readable claim file claims its UDIDs", () => {
    expect(lifecycle(files({})).claimedUdids()).toEqual([UDID]);
  });
});

describe("the skill catalog root is resolved in the domain's words", () => {
  const io = (resolve: PathJudgeIo["resolve"]) => stubOf<PathJudgeIo>({ realpath: codeless, resolve });
  it("absent is absent", () => {
    expect(catalogRootVerdict("/c/skills", io(() => absent()))).toEqual({ kind: "absent" });
  });
  it("any other failure refuses, named by its code or 'unreadable'", () => {
    expect(catalogRootVerdict("/c/skills", io(() => refused("EACCES")))).toEqual({ kind: "refused", why: "the managed skill catalog root /c/skills cannot be resolved (EACCES)" });
    expect(catalogRootVerdict("/c/skills", io(() => refused()))).toEqual({ kind: "refused", why: "the managed skill catalog root /c/skills cannot be resolved (unreadable)" });
  });
});

describe("a direct bootstrap reads its rig spec in the domain's words", () => {
  type Deps = ConstructorParameters<typeof BootstrapOrchestrator>[0];
  const bootstrap = (specFile: BootstrapSpecFile) => {
    const statuses: string[] = [];
    const orchestrator = new BootstrapOrchestrator(bootstrapOrchestratorDeps(
      { bundleInstallFacts: refusingBundleInstallFacts() },
      {
        specFile, fsOps: { readFile: codeless, exists: () => false },
        // workspaces-43k2.43: the run starts and settles through the run lifecycle; the status it settles at is what is recorded here.
        bootstrapRuns: stubOf<Deps["bootstrapRuns"]>({
          start: () => stubOf<ReturnType<Deps["bootstrapRuns"]["start"]>>({ id: "run-1", sourceRef: "/specs/rig.yaml" }),
          settle: (_run: unknown, outcome: { status: string }) => { statuses.push(outcome.status); return true; },
        }),
      },
    ));
    return { statuses, run: orchestrator.bootstrap({ mode: "apply", sourceRef: "/specs/rig.yaml" }) };
  };
  it("absent is file_not_found", async () => {
    const b = bootstrap({ read: () => absent() });
    const result = await b.run;
    expect(result.stages[0]).toMatchObject({ stage: "resolve_spec", status: "failed", detail: { code: "file_not_found", error: "nothing there" } });
    expect(b.statuses).toEqual(["failed"]);
  });
  it("any other failure is read_error, or parse_error by its message", async () => {
    expect((await bootstrap({ read: () => refused("EACCES") }).run).stages[0]).toMatchObject({ detail: { code: "read_error", error: "denied" } });
    expect((await bootstrap({ read: () => ({ kind: "unreadable", absent: false, message: "cannot parse it" }) }).run).stages[0]).toMatchObject({ detail: { code: "parse_error" } });
  });
});

describe("a port that throws instead of answering is a refusal at every site, never absent (as before the ports answered in these words)", () => {
  const boom = (): never => { throw Object.assign(new Error("ENOENT: thrown, not answered"), { code: "ENOENT" }); };
  it("permission drift: settings_unreadable", () => {
    const configuration = diagnoseRuntimePosture({
      runtime: "claude-code", cwd: "/tmp/ca023-project", applied: observeClaudePermission("--permission-mode acceptEdits"),
      fs: { readFile: boom, cwdReadable: () => true, commandAvailable: () => true, claudePermissionModes: () => ["acceptEdits"] },
      clock: systemClock,
    }).configuration;
    expect(configuration).toMatchObject({ comparison: "unknown", reason: "settings_unreadable" });
  });
  it("codex auth: unreadable, with no code", () => {
    const r = readCodexAuthMetadata({ listProfileNames: boom, readSeatRegistry: boom }, { CODEX_HOME: "/codex" });
    expect(r.profilesRead).toEqual({ status: "unreadable", code: "unknown" });
    expect(r.registry).toEqual({ status: "unreadable", code: "unknown", malformedRows: 0 });
  });
  it("claude usage: an unreadable canonical sidecar does not fall back", () => {
    const data = JSON.stringify({ seatSession: "a@rig", accountKind: "subscription", asOf: "2026-01-01T00:00:00Z", rateLimits: { five_hour: { usedPercent: 23, resetsAt: "2026-01-01T02:00:00Z" } } });
    const files: ClaudeUsageFiles = {
      list: (dir) => (dir === "/legacy" ? ["a@rig.json"] : []),
      read: () => data,
      readResult: (path) => (path.startsWith("/legacy/") ? { kind: "read", value: data } : boom()),
    };
    const signals = collectClaudeSignalsFromProviderUsageDirectory(files, "/cache", { now: () => parseInstant("2026-01-01T00:00:00.000Z") }, "/legacy");
    expect(signals.find((s) => s.seatSession === "a@rig")?.usedPercent).toBeUndefined();
  });
  it("simulator claims: unreadable", () => {
    const claimFiles: SimulatorClaimFiles = { readdir: boom, statFile: boom, readText: boom };
    const lifecycle = new SimulatorLifecycle(stubOf<SimulatorLifecycleDeps>({ clock: systemClock,
      records: stubOf<SimulatorLifecycleDeps["records"]>({}), eventBus: stubOf<SimulatorLifecycleDeps["eventBus"]>({}), claimFiles,
      claimDirs: () => ["/claims"], platform: "darwin", log: () => { return; },
    }));
    expect(lifecycle.claimedUdids()).toBeNull();
  });
  it("catalog root: refused, named 'unreadable'", () => {
    expect(catalogRootVerdict("/c/skills", stubOf<PathJudgeIo>({ realpath: boom, resolve: boom }))).toEqual({ kind: "refused", why: "the managed skill catalog root /c/skills cannot be resolved (unreadable)" });
  });
  it("spec source: unreadable, never absent", () => {
    expect(readSpecSource({ read: boom }, "/specs/rig.yaml")).toEqual({ kind: "unreadable", message: "ENOENT: thrown, not answered" });
    expect(readSpecSourceWith(boom, stubOf<GuardedReadOps>({}), "/specs/rig.yaml")).toEqual({ kind: "unreadable", message: "ENOENT: thrown, not answered" });
  });
});
