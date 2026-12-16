// The context-pack DEFAULT WORK CONTEXT (workspaces-43k2.50.10, F315): which named profile a profile request selects, what the
// caller's rig/seat and mission/slice parameters grant, and the default project -> mission -> slice (and seat) atoms a compose
// adds. Pure decisions over explicit facts. The route keeps every effect (settings reads, path resolution, the project.yaml
// read and parse, the compose itself) in its original order and maps each refusal to its status and words.
//
// TRUST BOUNDARY (unchanged from the route this came from): rig+seat is the caller's explicit grant of read access to that
// seat directory subtree, and mission is the grant of that mission directory subtree. A segment is one bounded token, so a
// query string can never walk the topology or workspace tree.

import { extname, isAbsolute } from "node:path";
import { AddressResolutionError, parseAddress } from "../markdown-address.js";
import type { ContextPackAtom, ContextPackProfile } from "./context-pack-types.js";
import type { ComposeSituation } from "./profile-composer.js";
import { sourceKindForAddress } from "./profile-source-resolver.js";

/** The altitude a default work atom delivers at, and whether its address came from the baseline or the project manifest. */
export type WorkAltitude = "project" | "mission" | "seat" | "slice";
export interface WorkPieceMeta {
  altitude: WorkAltitude;
  source: "default" | "manifest";
}
/** Work metadata per atom id, in the order the atoms were decided. */
export type WorkMetaEntries = [atomId: string, meta: WorkPieceMeta][];

const BOUNDED_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** One bounded path segment: a rig, seat, mission or slice name that cannot walk a tree. */
export function isBoundedSegment(value: string): boolean {
  return BOUNDED_SEGMENT.test(value);
}

// ---------------------------------------------------------------------------------------------------------------------------
// Profile selection
// ---------------------------------------------------------------------------------------------------------------------------

export type ProfileSelectionRefusal =
  | { kind: "profile-not-found"; requestedId: string; availableIds: string[] }
  | { kind: "profile-situation-mismatch"; profileId: string; situation: ComposeSituation }
  | { kind: "profile-runtime-mismatch"; profileId: string; runtime: ContextPackProfile["runtimes"][number] };

export type ProfileSelection =
  | { kind: "selected"; profile: ContextPackProfile | undefined }
  | { kind: "refuse"; refusal: ProfileSelectionRefusal };

/** A requested profile must exist, then apply to the situation, then to the runtime. No request selects none. */
export function selectContextProfile(request: {
  profiles: ContextPackProfile[] | undefined;
  requestedId: string | undefined;
  situation: ComposeSituation;
  runtime: ContextPackProfile["runtimes"][number];
}): ProfileSelection {
  const { profiles, requestedId, situation, runtime } = request;
  if (requestedId === undefined) return { kind: "selected", profile: undefined };
  const profile = profiles?.find((candidate) => candidate.id === requestedId);
  if (!profile) {
    return { kind: "refuse", refusal: { kind: "profile-not-found", requestedId, availableIds: profiles?.map((candidate) => candidate.id) ?? [] } };
  }
  if (!profile.situations.includes(situation)) {
    return { kind: "refuse", refusal: { kind: "profile-situation-mismatch", profileId: profile.id, situation } };
  }
  if (!profile.runtimes.includes(runtime)) {
    return { kind: "refuse", refusal: { kind: "profile-runtime-mismatch", profileId: profile.id, runtime } };
  }
  return { kind: "selected", profile };
}

// ---------------------------------------------------------------------------------------------------------------------------
// The seat grant
// ---------------------------------------------------------------------------------------------------------------------------

export type SeatContextDecision =
  | { kind: "absent" }
  | { kind: "refuse"; refusal: { kind: "invalid-seat-params" } }
  | { kind: "granted"; rig: string; seat: string; atoms: ContextPackAtom[]; meta: WorkMetaEntries };

/** Naming either of rig or seat asks for a seat grant; both must then be bounded segments. A grant adds the seat's LEARNED
 * atom to the profile's seat context. */
export function decideSeatContext(request: { rig: string | undefined; seat: string | undefined }): SeatContextDecision {
  const { rig, seat } = request;
  if (rig === undefined && seat === undefined) return { kind: "absent" };
  if (!rig || !seat || !isBoundedSegment(rig) || !isBoundedSegment(seat)) {
    return { kind: "refuse", refusal: { kind: "invalid-seat-params" } };
  }
  return {
    kind: "granted",
    rig,
    seat,
    atoms: [{
      id: "profile-seat-learned",
      address: "seat:LEARNED.md",
      taxonomy: "lore",
      situations: ["fresh"],
      purpose: "width",
      runtime: "any",
      order: 1,
      priority: "core",
    }],
    meta: [["profile-seat-learned", { altitude: "seat", source: "default" }]],
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// The mission/slice request
// ---------------------------------------------------------------------------------------------------------------------------

export type WorkContextRequestRefusal =
  | { kind: "profile-needs-seat"; profileId: string }
  | { kind: "profile-needs-work"; profileId: string }
  | { kind: "mission-required" }
  | { kind: "invalid-slice" }
  | { kind: "invalid-mission" };

export type WorkContextRequestDecision =
  | { kind: "no-mission" }
  | { kind: "mission"; mission: string; slice: string | undefined }
  | { kind: "refuse"; refusal: WorkContextRequestRefusal };

/** A selected profile's context phases name what the caller must supply: seat context needs the seat grant, and any of
 * project, mission or slice context needs both mission and slice. A slice needs its mission (project -> mission -> slice), and
 * both are bounded segments, the slice checked first. */
export function decideWorkContextRequest(request: {
  profile: ContextPackProfile | undefined;
  seatGranted: boolean;
  mission: string | undefined;
  slice: string | undefined;
}): WorkContextRequestDecision {
  const { profile, seatGranted, mission, slice } = request;
  const required = new Set(profile?.phases.flatMap((phase) => phase.context ?? []) ?? []);
  if (profile && required.has("seat") && !seatGranted) {
    return { kind: "refuse", refusal: { kind: "profile-needs-seat", profileId: profile.id } };
  }
  if (profile && (required.has("project") || required.has("mission") || required.has("slice")) && (!mission || !slice)) {
    return { kind: "refuse", refusal: { kind: "profile-needs-work", profileId: profile.id } };
  }
  if (slice !== undefined && mission === undefined) return { kind: "refuse", refusal: { kind: "mission-required" } };
  if (slice !== undefined && !isBoundedSegment(slice)) return { kind: "refuse", refusal: { kind: "invalid-slice" } };
  if (mission === undefined) return { kind: "no-mission" };
  if (!isBoundedSegment(mission)) return { kind: "refuse", refusal: { kind: "invalid-mission" } };
  return { kind: "mission", mission, slice };
}

// ---------------------------------------------------------------------------------------------------------------------------
// The mission walk
// ---------------------------------------------------------------------------------------------------------------------------

export type MissionWalkDecision =
  | { kind: "mission-root" }
  | { kind: "default-walk"; slice: string }
  | { kind: "refuse"; refusal: { kind: "slice-required" } | { kind: "legacy-default-fresh-only" } };

/** A mission alone grants its root; it is a no-op, so refused, unless the pack authors a project: or mission: atom or a
 * profile is selected. A mission with its slice asks for the bounded legacy default walk, which is fresh only. */
export function decideMissionWalk(request: {
  atoms: ContextPackAtom[];
  profile: ContextPackProfile | undefined;
  slice: string | undefined;
  situation: ComposeSituation;
}): MissionWalkDecision {
  const { atoms, profile, slice, situation } = request;
  if (slice === undefined) {
    const hasAuthoredWorkAtom = atoms.some((atom) => {
      const kind = sourceKindForAddress(atom.address);
      return kind === "project" || kind === "mission";
    });
    if (!hasAuthoredWorkAtom && !profile) return { kind: "refuse", refusal: { kind: "slice-required" } };
    return { kind: "mission-root" };
  }
  if (situation !== "fresh") return { kind: "refuse", refusal: { kind: "legacy-default-fresh-only" } };
  return { kind: "default-walk", slice };
}

export type LegacyWorkspaceDecision =
  | { kind: "proceed" }
  | { kind: "refuse"; refusal: { kind: "legacy-workspace-required"; slicesRoot: string } };

/** The default walk serves only the unambiguous single-project layout: slices_root is <workspace.root>/missions. The caller
 * resolves both paths; the refusal names slices_root as configured. */
export function decideLegacyWorkspace(facts: { slicesRoot: string; resolvedSlicesRoot: string; resolvedMissionsRoot: string }): LegacyWorkspaceDecision {
  if (facts.resolvedSlicesRoot !== facts.resolvedMissionsRoot) {
    return { kind: "refuse", refusal: { kind: "legacy-workspace-required", slicesRoot: facts.slicesRoot } };
  }
  return { kind: "proceed" };
}

// ---------------------------------------------------------------------------------------------------------------------------
// project.yaml install interpretation
// ---------------------------------------------------------------------------------------------------------------------------

/** A relative Markdown address: a non-empty, non-absolute path with no empty, `.` or `..` segment, ending .md or .markdown. */
export function isRelativeMarkdownAddress(value: unknown): value is string {
  if (typeof value !== "string") return false;
  let path: string;
  try {
    path = parseAddress(value).ref;
  } catch (err) {
    if (err instanceof AddressResolutionError) return false;
    throw err;
  }
  return path.length > 0 &&
    !isAbsolute(path) &&
    !path.split(/[\\/]/).some((segment) => segment.length === 0 || segment === "." || segment === "..") &&
    [".md", ".markdown"].includes(extname(path).toLowerCase());
}

/** The project manifest as the caller read it: absent, or the value its YAML parsed to. */
export type ProjectManifestFact = { kind: "absent" } | { kind: "parsed"; value: unknown };

export interface ProjectInstall {
  intent: string;
  intentSource: "default" | "manifest";
  context: string[];
  warnings: string[];
}

const INTENT_WARNING = "project.yaml: optional install.intent must be a relative Markdown address; ignored the invalid value and kept the baseline work install.";
const CONTEXT_WARNING = "project.yaml: optional install.context must be a list of relative Markdown addresses; ignored the invalid value and kept the baseline work install.";

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

/** project.yaml's optional install.intent replaces the baseline SPEC.md and install.context adds addresses after it. Each must
 * be relative Markdown; an invalid value is ignored with a warning and the baseline kept. */
export function interpretProjectInstall(manifest: ProjectManifestFact): ProjectInstall {
  const install: ProjectInstall = { intent: "SPEC.md", intentSource: "default", context: [], warnings: [] };
  if (manifest.kind === "absent") return install;
  const section = field(manifest.value, "install");
  const intent = field(section, "intent");
  if (isRelativeMarkdownAddress(intent)) {
    install.intent = intent;
    install.intentSource = "manifest";
  } else if (intent !== undefined) {
    install.warnings.push(INTENT_WARNING);
  }
  const context = field(section, "context");
  if (Array.isArray(context) && context.every(isRelativeMarkdownAddress)) {
    install.context = context;
  } else if (context !== undefined) {
    install.warnings.push(CONTEXT_WARNING);
  }
  return install;
}

// ---------------------------------------------------------------------------------------------------------------------------
// The default work atoms
// ---------------------------------------------------------------------------------------------------------------------------

export type DefaultWorkContextDecision =
  | {
    kind: "compose";
    /** The atoms the compose walks: the pack's own, with the default walk appended on the legacy path. */
    atoms: ContextPackAtom[];
    /** The profile's project/mission/slice context slots; empty on the legacy path. */
    contextAtoms: Partial<Record<"project" | "mission" | "slice", ContextPackAtom[]>>;
    meta: WorkMetaEntries;
  }
  | { kind: "refuse"; refusal: { kind: "default-atom-conflict"; atomId: string } };

function workAtom(id: string, address: string, order: number, purpose: "depth" | "width", requires?: string): ContextPackAtom {
  return {
    id,
    address,
    taxonomy: "mission",
    situations: ["fresh"],
    purpose,
    runtime: "any",
    order,
    ...(requires !== undefined ? { requires: [requires] } : {}),
    priority: "core",
  };
}

/** The default walk: project intent, then each project context address, then the mission SPEC, then the slice SPEC, each
 * requiring the one before and ordered after the pack's highest atom. Its ids are reserved under the path's prefix
 * (`profile-` when a profile is selected, else `legacy-default-`); a pack declaring one is refused. A selected profile takes
 * the walk in its context slots, with the mission arrangement and progress and the slice progress beside it; otherwise the
 * walk is appended to the pack's atoms. */
export function composeDefaultWorkContext(request: {
  atoms: ContextPackAtom[];
  profile: ContextPackProfile | undefined;
  slice: string;
  install: ProjectInstall;
}): DefaultWorkContextDecision {
  const { atoms, profile, slice, install } = request;
  const prefix = profile ? "profile" : "legacy-default";
  const maxOrder = atoms.reduce((max, atom) => Math.max(max, atom.order), Number.MIN_SAFE_INTEGER);
  const projectSpec = workAtom(`${prefix}-project-spec`, `project:${install.intent}`, maxOrder + 1, "depth");
  const projectContextAtoms = install.context.map((address, index) => workAtom(
    `${prefix}-project-context-${String(index + 1)}`,
    `project:${address}`,
    maxOrder + index + 2,
    "depth",
    index === 0 ? `${prefix}-project-spec` : `${prefix}-project-context-${String(index)}`,
  ));
  const projectAtoms: ContextPackAtom[] = [projectSpec, ...projectContextAtoms];
  const finalProjectAtom = projectContextAtoms.at(-1) ?? projectSpec;
  const missionSpec = workAtom(`${prefix}-mission-spec`, "mission:SPEC.md", finalProjectAtom.order + 1, "depth", finalProjectAtom.id);
  const sliceSpec = workAtom(`${prefix}-slice-spec`, `mission:slices/${slice}/SPEC.md`, finalProjectAtom.order + 2, "depth", missionSpec.id);
  const walk = [...projectAtoms, missionSpec, sliceSpec];

  const collision = walk.find((atom) => atoms.some((existing) => existing.id === atom.id));
  if (collision) return { kind: "refuse", refusal: { kind: "default-atom-conflict", atomId: collision.id } };

  const meta: WorkMetaEntries = [
    [projectSpec.id, { altitude: "project", source: install.intentSource }],
    ...projectContextAtoms.map((atom): [string, WorkPieceMeta] => [atom.id, { altitude: "project", source: "manifest" }]),
    [missionSpec.id, { altitude: "mission", source: "default" }],
    [sliceSpec.id, { altitude: "slice", source: "default" }],
  ];
  if (!profile) return { kind: "compose", atoms: [...atoms, ...walk], contextAtoms: {}, meta };

  const arrangement = workAtom("profile-mission-arrangement", "mission:mission.yaml", missionSpec.order + 1, "width");
  const missionProgress = workAtom("profile-mission-progress", "mission:PROGRESS.md", missionSpec.order + 2, "width");
  const sliceProgress = workAtom("profile-slice-progress", `mission:slices/${slice}/PROGRESS.md`, sliceSpec.order + 1, "width");
  return {
    kind: "compose",
    atoms,
    contextAtoms: { project: projectAtoms, mission: [missionSpec, arrangement, missionProgress], slice: [sliceSpec, sliceProgress] },
    meta: [
      ...meta,
      [arrangement.id, { altitude: "mission", source: "default" }],
      [missionProgress.id, { altitude: "mission", source: "default" }],
      [sliceProgress.id, { altitude: "slice", source: "default" }],
    ],
  };
}
