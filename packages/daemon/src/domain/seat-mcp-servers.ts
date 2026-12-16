import { createHash } from "node:crypto";
import nodePath from "node:path";
import { RigSpecCodec } from "./rigspec-codec.js";
import { resolveRigSpecForHost, RigSpecSchema } from "./rigspec-schema.js";
import type { SpecHostSelector } from "./rigspec-host-overlay.js";
import { specMemberForSeat } from "./surge-seat.js";
import type { RigSpec, RigSpecPod, RigSpecPodMember } from "./rigspec-types.js";
import { reanchorShippedSpecPath } from "./builtin-startup-files.js";
import { PROJECT_RIG_WORKSPACES, projectRigSlug } from "./project-rig.js";
import { judgeSpecSource, readSpecSourceWith, specSourceRefused, specSourceTrustOf, type SpecSourceFiles } from "./recorded-spec-source-judge.js";
import { checkGuardedFileWith, SPEC_FILE_KIND } from "./culture-file-guard.js";
import {
  commandBinarySha256, mcpArgFilePins, mcpServerPlacementProblem, normalizeMcpServers, serializeMcpServer, specFileTrustProblem, validateMcpServersBlock,
  type McpArgFilePin, type PathJudgeIo, type SeatMcpSelection, type SeatMcpServer,
} from "./provider/ports.js";
import { qualifyLogicalId, type LogicalId } from "./logical-id.js";
import { readOrRefuse } from "./files/ports.js";
import type { NodeId } from "./node-id.js";
import type { Instant } from "./time-values.js";

/**
 * One seat instance's switched-on MCP servers (`nodes.seat_mcp_servers`, JSON; migrated from
 * `codex_mcp_servers` in migration 145). Supports codex, claude-code, and pi seats.
 *
 * A rig spec member DECLARES a server; every seat instance of that member starts with it OFF. `rig seat
 * set-mcp <seat> <name> on` reads the declaration from the rig's RECORDED spec source as that file is now
 * (the OF-32 rule: a library link reaches the release it points at today), checks it, and stores a
 * snapshot here; `off` removes it. Launches read only this column: no launch path reads a spec file, and
 * a later spec edit changes nothing until someone switches the server on again.
 */
export interface StoredSeatMcpServer {
  /** The declaration in spec spelling, as read when it was switched on. */
  declaration: Record<string, unknown>;
  /** Directory of the spec file it was read from (the command may never lie inside it). */
  specDir: string;
  /** The spec file it was read from, after links. */
  declaredIn: string;
  switchedOnAt: Instant;
  /** The file the command resolved to at switch-on, and its sha256; every launch recomputes the hash. */
  commandPath: string;
  commandSha256: string;
  /** The files named in the declaration's args (config files), pinned at switch-on like the binary (OF-50). */
  argFiles: McpArgFilePin[];
  /** Where the declaration came from: the rig's recorded spec source, or a file the operator named (--spec). */
  specSource: "recorded" | "operator";
  /** sha256 of the spec file's bytes as read at switch-on. */
  specSha256: string;
}

export interface SeatMcpStorage {
  readColumn(nodeId: NodeId): { present: boolean; value: string | null };
  writeColumn(nodeId: NodeId, value: string | null): boolean;
}

type Stored = Record<string, StoredSeatMcpServer>;

function isValidMcpArgFilePin(f: unknown): f is McpArgFilePin {
  if (!f || typeof f !== "object") return false;
  const candidate = f as { arg?: unknown; realPath?: unknown; sha256?: unknown };
  return typeof candidate.arg === "string"
    && typeof candidate.realPath === "string"
    && typeof candidate.sha256 === "string"
    && /^[0-9a-f]{64}$/.test(candidate.sha256);
}

function parseStored(value: string | null): { ok: true; stored: Stored } | { ok: false; error: string } {
  if (value === null || value === "") return { ok: true, stored: {} };
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return { ok: false, error: "the stored selection is not valid JSON" }; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, error: "the stored selection is not an object" };
  return { ok: true, stored: parsed as Stored };
}

/** What every Codex launch of this seat renders. Unreadable or invalid storage is an error, never "none". */
export function readSeatMcpSelection(storage: SeatMcpStorage, nodeId: NodeId): SeatMcpSelection {
  const column = storage.readColumn(nodeId);
  const parsed = parseStored(column.value);
  if (!parsed.ok) return parsed;
  const servers: SeatMcpServer[] = [];
  for (const [name, rawEntry] of Object.entries(parsed.stored as Record<string, unknown>)) {
    const entry = rawEntry && typeof rawEntry === "object" ? (rawEntry as typeof parsed.stored[string]) : null;
    const errors = entry ? validateMcpServersBlock({ [name]: entry.declaration }, "codex", "stored") : ["not an object"];
    if (errors.length || !entry || typeof entry.specDir !== "string") {
      return { ok: false, error: `stored server "${name}" is invalid (${errors.join("; ") || "no spec directory"})` };
    }
    if (typeof entry.commandSha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.commandSha256)) {
      return { ok: false, error: `stored server "${name}" has no pinned binary checksum; switch it on again` };
    }
    // An entry stored before OF-50 has no pins for the files its args name. Refused, not warned: it cannot be told
    // apart from a server whose config file was never pinned, and a launch would run unverified config.
    const files = (entry as { argFiles?: unknown }).argFiles;
    if (!Array.isArray(files) || !files.every(isValidMcpArgFilePin)) {
      return { ok: false, error: `stored server "${name}" has no pinned config files (it was switched on before they were pinned); switch it on again` };
    }
    const normalized = normalizeMcpServers({ [name]: entry.declaration })?.[name];
    if (!normalized) {
      throw new Error(`Expected normalized MCP server declaration for "${name}"`);
    }
    servers.push({ name, declaration: normalized, specDir: entry.specDir, commandSha256: entry.commandSha256, argFiles: files });
  }
  return { ok: true, servers };
}

/** The names switched on for this seat (for reports); null when the storage cannot be read. */
export function switchedOnSeatMcpNames(storage: SeatMcpStorage, nodeId: NodeId): string[] | null {
  const parsed = parseStored(storage.readColumn(nodeId).value);
  return parsed.ok ? Object.keys(parsed.stored).sort() : null;
}

/** Write one server's entry (or remove it with null). False when the column is missing or no row matched. */
export function writeSeatMcpSelection(storage: SeatMcpStorage, nodeId: NodeId, name: string, entry: StoredSeatMcpServer | null): boolean {
  const column = storage.readColumn(nodeId);
  if (!column.present) return false;
  const parsed = parseStored(column.value);
  // A Map, so no server name can reach an object's prototype (assigning `__proto__` would store nothing).
  const stored: Map<string, StoredSeatMcpServer> = new Map(parsed.ok ? Object.entries(parsed.stored) : []);
  if (entry) stored.set(name, entry); else stored.delete(name);
  const value = stored.size ? JSON.stringify(Object.fromEntries(stored)) : null;
  return storage.writeColumn(nodeId, value);
}

export const declarationSha256 = (declaration: Record<string, unknown>): string =>
  createHash("sha256").update(JSON.stringify(declaration)).digest("hex");

export type DeclaredServerRead =
  | { ok: true; entry: StoredSeatMcpServer }
  | { ok: false; code: "mcp_spec_source_unrecorded" | "mcp_spec_source_unavailable" | "mcp_spec_source_changed" | "mcp_server_undeclared" | "mcp_server_unusable"
      | "mcp_spec_file_unavailable" | "mcp_spec_rig_mismatch" | "mcp_spec_file_untrusted" | "mcp_spec_source_untrusted" | "mcp_spec_host_ambiguous" | "mcp_spec_host_identity_unavailable"; message: string };

/** Why a spec could not be read for a seat; each caller maps a kind to its own refusal code. */
export type TrustedSeatSpecFailureKind =
  | "unrecorded"
  | "unavailable"
  | "file_unavailable"
  | "untrusted"
  | "file_untrusted"
  | "rig_mismatch"
  | "host_ambiguous"
  | "host_identity_unavailable"
  | "invalid_skill_sources"
  | "file_invalid_skill_sources";
export type TrustedSeatSpecRead =
  | { ok: true; specPath: string; specSha256: string; operator: boolean; raw: Record<string, unknown>; spec: RigSpec; matchedHost: string | null; pod?: RigSpecPod; member?: RigSpecPodMember;
      /** True when `member` is the base member of a surge seat (`<member><N>`, see surge-seat.ts), not the seat's own declaration. */
      surge?: boolean }
  | { ok: false; kind: TrustedSeatSpecFailureKind; message: string;
      /** The schema's own errors, present only when the spec was read and failed `RigSpecSchema.validate`. */
      validationErrors?: readonly string[] };

/**
 * The one trusted read of a rig spec file on behalf of a seat (OF-283 shares it between `set-mcp` and `apply-spec`): the
 * rig's recorded spec source, or an operator-named file, judged by the same rules at every read (OF-49 / OF-103), read,
 * parsed, validated whole, and (for an operator-named file) matched to the seat's rig. It returns the seat's member when the
 * spec declares it; what the caller then checks about the member is the caller's. Reads only.
 */
/** workspaces-c2w/ah4: the spec source files port for the recorded-spec judge, over the path-judge port (workspaces-pocg.10.3): realpath
 *  from the io, and the text through the guarded read with SPEC_FILE_KIND, so a FIFO, a file with more than one hard link and one over
 *  the size cap are refused, never read. Built per read from the io the caller passes: there is no module-level file system. */
function seatSpecSourceFiles(io: PathJudgeIo): SpecSourceFiles {
  return {
    realpath: (p) => io.realpath(p),
    readText: (p) => {
      const checked = checkGuardedFileWith(io.guardedRead, SPEC_FILE_KIND, p, p);
      if (checked.ok) return checked.content;
      // Not found throws plainly: this text's one reader (the judge's specNameAt) takes any throw as "no name" (workspaces-ca02.5).
      if (checked.reason === "not_found") throw new Error(checked.message);
      throw specSourceRefused(checked.message);
    },
    read: (p) => readSpecSourceWith((q) => io.resolve(q), io.guardedRead, p),
  };
}

export function readTrustedSeatSpec(input: {
  specSource: string | null;
  operatorSpecFile?: string;
  rigName: string;
  node: { logicalId: LogicalId; cwd: string | null };
  /** What the caller reads the spec for, named in the refusal messages ("MCP servers"). */
  purpose: string;
  /** Read a surge seat (`<pod>.<member><N>`) as declared by its base member (specMemberForSeat). Off: exact ids only. */
  surgeMembers?: boolean;
  trustedSpecRoots?: string[];
  io: PathJudgeIo;
  /** The shared-docs rigs folder the recorded source may sit in (exactly <name>/rig.yaml): the host's, named by the caller. */
  recordedExactDepthRoot: () => string;
  /** workspaces-o9o.91: the running install's daemon folder (SpecSourceTrust.runningInstall). */
  runningInstall?: () => string | null;
  /** workspaces-j6qm: this host's overlay selector (`host.name` + `self_host_identity`). */
  hostSelector?: SpecHostSelector;
}): TrustedSeatSpecRead {
  const operator = input.operatorSpecFile !== undefined;
  const specSource = input.operatorSpecFile !== undefined ? input.operatorSpecFile : input.specSource;
  if (!specSource) {
    return { ok: false, kind: "unrecorded", message: "This rig has no recorded spec source (it was launched before OpenRig recorded one, or from text). Name the reviewed spec file with --spec <file>, or relaunch the rig from its spec file." };
  }
  const unavailable = (detail: string, validationErrors?: readonly string[]): TrustedSeatSpecRead => operator
    ? { ok: false, kind: "file_unavailable", message: `The spec file ${specSource} cannot be used for ${input.purpose}: ${detail}`, ...(validationErrors ? { validationErrors } : {}) }
    : { ok: false, kind: "unavailable", message: `This rig's spec source ${specSource} cannot be read for ${input.purpose}: ${detail}`, ...(validationErrors ? { validationErrors } : {}) };
  if (!nodePath.isAbsolute(specSource)) return unavailable("it is not an absolute path.");
  // The operator-named file decides what runs, and a seat chooses the path it sends, so it must lie under a
  // trusted spec root (Jim, 2026-10-20, "Allow-list": re-check F1, R1, R2), compared by identity, with one link,
  // and pass the deny and ownership rules too.
  // OF-103 / OF-49: the RECORDED source is judged by the same rules `rig spec-source set` applies, at every read, because
  // it decides what runs just as an operator-named file does (a value recorded by `rig up`, or a file or link changed
  // after `set`, is not trusted for having been recorded). An operator-named file is read with the recorded directory as a
  // root only when the recorded source itself passes.
  const trust = specSourceTrustOf(seatSpecSourceFiles(input.io), { specRoots: () => input.trustedSpecRoots ?? [], io: input.io, ...(input.runningInstall ? { runningInstall: input.runningInstall } : {}) }, input.recordedExactDepthRoot);
  const runningInstall = input.runningInstall?.() ?? null;
  let recordedPasses = false;
  if (input.specSource && nodePath.isAbsolute(input.specSource)) {
    const judged = judgeSpecSource({ specSource: input.specSource, use: "read", rigName: input.rigName, seatFolders: input.node.cwd ? [input.node.cwd] : [], trust });
    recordedPasses = judged.ok;
    if (!operator && !judged.ok && judged.code !== "spec_unreadable") {
      return { ok: false, kind: "untrusted", message: `This rig's spec source ${input.specSource} is not trusted for ${input.purpose}: ${judged.message}` };
    }
  }
  if (operator) {
    let problem = specFileTrustProblem(specSource, input.trustedSpecRoots ?? [], input.node.cwd, input.io, { runningInstall });
    if (problem && input.specSource && recordedPasses) {
      // The recorded spec's own folder is a root for a SIBLING file only (a spec file directly beside it), never for what lies
      // deeper: when the recorded source sits in the shared-docs rigs folder (<rig>/rig.yaml), the folders below it
      // (<rig>/state/<pod>) are Codex state folders a sandboxed seat can write.
      try {
        const exists = (p: string) => { try { input.io.realpath(p); return true; } catch { return false; } };
        const recordedDir = nodePath.dirname(input.io.realpath(reanchorShippedSpecPath(input.specSource, runningInstall ? nodePath.join(runningInstall, "specs") : undefined, exists)));
        const operatorDir = nodePath.dirname(input.io.realpath(specSource));
        if (operatorDir === recordedDir) problem = specFileTrustProblem(specSource, [recordedDir], input.node.cwd, input.io, { runningInstall });
      } catch { /* unreadable: not a root */ }
    }
    if (problem) {
      return { ok: false, kind: "file_untrusted", message: `The spec file ${specSource} cannot be trusted for ${input.purpose}: ${problem}. Name the reviewed release copy (~/.agents-release/...), a spec in the spec library, or the rig's own spec file.` };
    }
  }
  // workspaces-ca02.5: where the spec leads, in the port's words; the platform's code is shown, never compared.
  const exists = (p: string) => { try { input.io.realpath(p); return true; } catch { return false; } };
  const leadsTo = readOrRefuse(() => input.io.resolve(operator ? specSource : reanchorShippedSpecPath(specSource, undefined, exists)));
  if (leadsTo.kind === "unreadable") return unavailable(`it could not be read (${leadsTo.code ?? leadsTo.message}).`);
  // A recorded source reaches here unjudged only when the judge could not resolve it (spec_unreadable): it stays refused even when the
  // resolve above then leads somewhere (it appeared between the two reads), so nothing unjudged is read.
  if (!operator && !recordedPasses) return unavailable("it could not be resolved when it was judged.");
  const specPath = leadsTo.value;
  // workspaces-ah4: the spec's bytes through the guarded read (SPEC_FILE_KIND), the one rule at every reader of a recorded spec.
  const checked = checkGuardedFileWith(input.io.guardedRead, SPEC_FILE_KIND, specPath, specPath);
  if (!checked.ok) {
    return unavailable(checked.reason === "not_found" ? `it could not be read (ENOENT).` : `it was refused (${checked.message}).`);
  }
  const bytes = checked.raw;
  const yaml = bytes.toString("utf-8");
  const specSha256 = createHash("sha256").update(bytes).digest("hex");
  let raw: unknown;
  try { raw = RigSpecCodec.parse(yaml); } catch (err) { return unavailable(`it no longer parses (${(err as Error).message}).`); }
  const validation = RigSpecSchema.validate(raw);
  if (!validation.valid) {
    const detail = `it no longer validates (${validation.errors.join("; ")}).`;
    if (validation.invalidSections?.includes("skill_sources")) {
      return operator
        ? { ok: false, kind: "file_invalid_skill_sources", message: `The spec file ${specSource} cannot be used for ${input.purpose}: ${detail}`, validationErrors: validation.errors }
        : { ok: false, kind: "invalid_skill_sources", message: `This rig's spec source ${specSource} cannot be read for ${input.purpose}: ${detail}`, validationErrors: validation.errors };
    }
    return unavailable(detail, validation.errors);
  }
  const resolved = resolveRigSpecForHost(raw as Record<string, unknown>, input.hostSelector ?? {});
  if (!resolved.ok) {
    return {
      ok: false,
      kind: resolved.error === "spec_host_identity_unavailable" ? "host_identity_unavailable" : "host_ambiguous",
      message: resolved.message,
    };
  }
  const { raw: effectiveRaw, spec, matchedHost } = resolved;
  const node = input.node;
  if (operator && !declaresRig(effectiveRaw, input.rigName, node.cwd)) {
    return { ok: false, kind: "rig_mismatch", message: `The spec file ${specPath} declares rig "${spec.name}", not this seat's rig "${input.rigName}"${effectiveRaw["project_rig"] === true ? " (as a project rig it would name the rig after its project folder, which is not this seat's)" : ""}.` };
  }
  if (input.surgeMembers) {
    const declared = specMemberForSeat(spec.pods, node.logicalId);
    return { ok: true, specPath, specSha256, operator, raw: effectiveRaw, spec, matchedHost,
      ...(declared ? { pod: declared.pod, member: declared.member, surge: declared.surge } : {}) };
  }
  const pod = spec.pods.find((p) => p.members.some((m) => `${p.id}.${m.id}` === node.logicalId));
  const member = pod?.members.find((m) => qualifyLogicalId(pod.id, m.id) === node.logicalId);
  return { ok: true, specPath, specSha256, operator, raw: effectiveRaw, spec, matchedHost, ...(pod ? { pod } : {}), ...(member ? { member } : {}) };
}


const MCP_REFUSAL_CODE = {
  unrecorded: "mcp_spec_source_unrecorded", unavailable: "mcp_spec_source_unavailable", file_unavailable: "mcp_spec_file_unavailable",
  untrusted: "mcp_spec_source_untrusted", file_untrusted: "mcp_spec_file_untrusted", rig_mismatch: "mcp_spec_rig_mismatch",
  host_ambiguous: "mcp_spec_host_ambiguous", host_identity_unavailable: "mcp_spec_host_identity_unavailable",
  invalid_skill_sources: "mcp_spec_source_unavailable", file_invalid_skill_sources: "mcp_spec_file_unavailable",
} as const;

/**
 * Read one declared server for one seat from its rig's recorded spec source, as that file is now, and
 * check it as a launch will: the spec still validates, still declares this seat with the same runtime,
 * agent and profile, declares the server, and its command is an existing executable outside the seat's
 * directory and the spec's directory. Reads only.
 */
export function readDeclaredMcpServer(input: {
  /** The rig's recorded spec source (rigs.spec_source_path), used unless the operator names a file. */
  specSource: string | null;
  /** `rig seat set-mcp --spec <file>` (Jim, 2026-10-20): an absolute path the operator chose. It must declare
   *  this rig by name; it is used when nothing is recorded and overrides what is. */
  operatorSpecFile?: string;
  rigName: string;
  server: string;
  node: { logicalId: LogicalId; runtime: string | null; agentRef: string | null; profile: string | null; cwd: string | null };
  now: () => Instant;
  /** Roots an operator-named spec must lie under (released copies, spec library); the recorded spec directory
   *  is added here. Empty: no --spec file is accepted. */
  trustedSpecRoots?: string[];
  /** The trust rule's file-system reads; production never passes it. */
  io: PathJudgeIo;
  /** The shared-docs rigs folder the recorded source may sit in (exactly <name>/rig.yaml): the host's, named by the caller. */
  recordedExactDepthRoot: () => string;
  /** workspaces-o9o.91: the running install's daemon folder (SpecSourceTrust.runningInstall). */
  runningInstall?: () => string | null;
  /** workspaces-j6qm: this host's overlay selector (`host.name` + `self_host_identity`). */
  hostSelector?: SpecHostSelector;
}): DeclaredServerRead {
  const read = readTrustedSeatSpec({
    specSource: input.specSource, rigName: input.rigName, node: input.node, purpose: "MCP servers",
    ...(input.operatorSpecFile !== undefined ? { operatorSpecFile: input.operatorSpecFile } : {}),
    ...(input.trustedSpecRoots ? { trustedSpecRoots: input.trustedSpecRoots } : {}),
    io: input.io,
    recordedExactDepthRoot: input.recordedExactDepthRoot,
    ...(input.runningInstall ? { runningInstall: input.runningInstall } : {}),
    ...(input.hostSelector ? { hostSelector: input.hostSelector } : {}),
  });
  if (!read.ok) return { ok: false, code: MCP_REFUSAL_CODE[read.kind], message: read.message };
  const { specPath, specSha256, operator, pod, member } = read;
  const node = input.node;
  if (!pod || !member) return { ok: false, code: "mcp_server_undeclared", message: `The spec ${specPath} does not declare seat ${node.logicalId}, so it declares no MCP server for it.` };
  const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);
  const drift = [
    !same(member.runtime, node.runtime) ? `runtime ${member.runtime} (seat: ${node.runtime ?? "none"})` : null,
    !same(member.agentRef, node.agentRef) ? `agent_ref ${member.agentRef} (seat: ${node.agentRef ?? "none"})` : null,
    !same(member.profile, node.profile) ? `profile ${member.profile} (seat: ${node.profile ?? "none"})` : null,
  ].filter((d): d is string => d !== null);
  if (drift.length) return { ok: false, code: "mcp_spec_source_changed", message: `The spec ${specPath} no longer matches this seat: it now declares ${drift.join(", ")}.` };
  const declaration = member.mcpServers?.[input.server];
  if (!declaration) {
    const declared = Object.keys(member.mcpServers ?? {}).sort();
    return { ok: false, code: "mcp_server_undeclared", message: `The spec ${specPath} declares no MCP server "${input.server}" for ${node.logicalId}${declared.length ? ` (it declares: ${declared.join(", ")})` : ""}.` };
  }
  const specDir = nodePath.dirname(specPath);
  const place = mcpServerPlacementProblem(declaration, { seatCwd: node.cwd, specDir }, { requireExecutable: true }, input.io);
  if (place) return { ok: false, code: "mcp_server_unusable", message: `MCP server "${input.server}" cannot be switched on: ${place}.` };
  const commandSha256 = commandBinarySha256(declaration.command, input.io);
  if (!commandSha256) return { ok: false, code: "mcp_server_unusable", message: `MCP server "${input.server}" cannot be switched on: its command ${declaration.command} cannot be read to pin its checksum.` };
  const argFiles = mcpArgFilePins(declaration.args, input.io, { seatCwd: node.cwd });
  if (!argFiles.ok) return { ok: false, code: "mcp_server_unusable", message: `MCP server "${input.server}" cannot be switched on: ${argFiles.error}.` };
  return { ok: true, entry: { declaration: serializeMcpServer(declaration), specDir, declaredIn: specPath, switchedOnAt: input.now(),
    commandPath: input.io.realpath(declaration.command), commandSha256, argFiles: argFiles.pins, specSource: operator ? "operator" : "recorded", specSha256 } };
}

/**
 * Whether a spec declares this rig: by name, or, for a project rig, by the name `rig up --cwd <project>`
 * gives it (the project folder's slug), judged from the seat's own folder <project>/.workspaces/<pod>-<member>.
 *
 * TRUST BOUNDARY: this is a typo guard, not a security boundary. A project-rig spec matches any seat of any
 * project it could be launched into, and a plain spec's `name` is whatever the file says, so the match binds
 * nothing about who wrote the file (security re-check of aa8b6af1). What makes an operator-named spec safe to
 * act on is the file's place and ownership (untrustedPathProblem above), never this comparison.
 */
export function declaresRig(raw: Record<string, unknown>, rigName: string, seatCwd: string | null): boolean {
  if (raw["name"] === rigName) return true;
  if (raw["project_rig"] !== true || !seatCwd) return false;
  const workspaces = nodePath.dirname(seatCwd);
  return nodePath.basename(workspaces) === PROJECT_RIG_WORKSPACES && projectRigSlug(nodePath.dirname(workspaces)) === rigName;
}
