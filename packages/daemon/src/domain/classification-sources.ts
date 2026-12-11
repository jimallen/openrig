import path from "node:path";
import { createHash } from "node:crypto";
import { parse } from "yaml";
import { workSource, insideProject, type ProjectRead, type ProjectReader } from "./workspace/project-read.js";
import type { FileReader } from "./files/files-ports.js";
import { isMissionDotId, isSliceDotId } from "./scope/dot-id.js";
import type { StreamStore } from "./stream-store.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";
import type { ClassifierOccupants } from "./classification-ports.js";

export type BoundedTextReader = (file: string, limit: number) => string;

export const sourceHash = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
export interface ClassifierOccupant { nodeId: NodeId; rigId: RigId; session: string; generation: string }

// Same real running-session/tenure sources as startup liveness. No daemon pseudo-session.
export function classifierOccupant(occupants: ClassifierOccupants, session: string): ClassifierOccupant | null {
  const rows = occupants.candidatesFor(session);
  return rows.length === 1 && rows[0]!.generation ? rows[0]! : null;
}

/** What a classifier reads: the project's files, its scopes, the occupant roster and the recent stream. */
export interface ClassificationSourceSet {
  project: { id: string; root: string; missionsRoot: string; files: Array<{ source: string; hash: string }> };
  scopes: Array<{ id: string; source: string; hash: string }>;
  rosterSource: string;
  roster: ClassifierOccupant[];
  recent: Array<{ streamItemId: string; body: string; bodyTruncated: boolean; sourceSession: string; evidenceRef: string }>;
}

/** A classifier occupant's sources at one reading, their version hash, and what could not be read. */
export interface ClassificationSources {
  occupant: ClassifierOccupant; observedAt: string; version: string; sources: ClassificationSourceSet; unavailable: string[]; duplicateCoverage: string;
}

export function classificationSources(
  reader: ProjectReader & Pick<FileReader, "facts">,
  occupants: ClassifierOccupants,
  project: ProjectRead,
  occupant: ClassifierOccupant,
  stream: StreamStore,
  readBounded: BoundedTextReader,
): ClassificationSources {
  const unavailable: string[] = [];
  const scopes: { id: string; source: string; hash: string }[] = [];
  const observedAt = new Date().toISOString();
  let sourceBytes = 0;
  const readScope = (dir: string, missionId?: string): string => {
    if (scopes.length >= 1000) throw Error("scope count exceeds 1000");
    const source = insideProject(reader, project.root, workSource(reader, project.root, dir, false));
    const facts = reader.facts(source);
    if (facts.kind === "unreadable") throw Error(facts.message);
    const size = facts.size;
    if (size > 128 * 1024 || (sourceBytes += size) > 4 * 1024 * 1024) throw Error("scope source byte limit");
    const text = readBounded(source, Math.min(128 * 1024, 4 * 1024 * 1024 - sourceBytes + size));
    const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    const parsedFront: unknown = front ? parse(front[1]!) : undefined;
    const id: unknown = parsedFront !== null && typeof parsedFront === "object" && !Array.isArray(parsedFront)
      ? (parsedFront as Record<string, unknown>)["id"]
      : undefined;
    if (typeof id !== "string" || !(missionId ? isSliceDotId(id) && id.startsWith(missionId + ".") : isMissionDotId(id))) {
      throw Error(`canonical ${missionId ? "slice" : "mission"} ID unavailable: ${source}`);
    }
    if (scopes.some(x => x.id === id)) throw Error(`ambiguous scope ID: ${id}`);
    scopes.push({ id, source, hash: sourceHash(text) });
    return id;
  };
  const projectSources: {source: string; hash: string}[] = [];
  try {
    for (const source of [project.sourcePath, path.join(project.root, "project.yaml")]) {
      if (!source || !reader.exists(source) || projectSources.some(x => x.source === source)) continue;
      const actual = insideProject(reader, project.root, source);
      projectSources.push({source: actual, hash: sourceHash(readBounded(actual, 128 * 1024))});
    }
    if (!projectSources.length) throw Error("project source unavailable");
    insideProject(reader, project.root, project.missionsRoot);
    const missionsListing = reader.readDirectory(project.missionsRoot);
    if (missionsListing.kind !== "listed") throw Error(missionsListing.message);
    const missions = missionsListing.entries.filter(x => x.kind !== "file").sort((a,b) => a.name.localeCompare(b.name));
    if (missions.length > 1000) throw Error("mission count exceeds 1000");
    for (const mission of missions) {
      const dir = path.join(project.missionsRoot, mission.name);
      const id = readScope(dir);
      const slices = path.join(dir, "slices");
      if (!reader.exists(slices)) continue;
      insideProject(reader, project.root, slices);
      const childrenListing = reader.readDirectory(slices);
      if (childrenListing.kind !== "listed") throw Error(childrenListing.message);
      const children = childrenListing.entries.filter(x => x.kind !== "file").sort((a,b) => a.name.localeCompare(b.name));
      if (children.length + scopes.length > 1000) throw Error("scope count exceeds 1000");
      for (const child of children) readScope(path.join(slices, child.name), id);
    }
  } catch (error) { unavailable.push(error instanceof Error ? error.message : "scope sources unavailable"); }
  const names = occupants.rosterSessions(occupant.rigId, 1001).map((session) => ({ session }));
  const roster = names.flatMap(x => { const row = classifierOccupant(occupants, x.session); return row ? [row] : []; });
  if (names.length > 1000) unavailable.push("roster exceeds 1000");
  const recent = stream.list({ limit: 100, direction: "latest" }).map(item => ({
    streamItemId: item.streamItemId, body: item.body.slice(0, 2000), bodyTruncated: item.body.length > 2000, sourceSession: item.sourceSession,
    evidenceRef: `stream:${item.streamItemId}:${sourceHash(item.body)}`,
  }));
  const sources = { project: { id: project.id, root: project.root, missionsRoot: project.missionsRoot, files: projectSources }, scopes, rosterSource: "bindings + running sessions + latest occupant_tenures in the classifier rig", roster: roster.slice(0,1000), recent };
  return { occupant, observedAt, version: sourceHash(JSON.stringify({sources, unavailable})), sources, unavailable,
    duplicateCoverage: "Most recent 100 nonarchived items; a retrieval miss is unknown, not no duplicate." };
}
