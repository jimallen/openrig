// workspaces-pocg.32.1 — a mission's authored status, owned by the slices context.
//
// Invariant: a mission's status has exactly one authoritative owner.
//   1. `mission.yaml` `metadata.status`, when the mission has a manifest;
//   2. else the resolved node document's front matter (SPEC.md, then the legacy README.md: scope/node-file.ts);
//   3. else a new SPEC.md, authored under the current name.
// Completing a mission writes `complete` to that owner and to no other file.
//
// Reads: the manifest half is the proof context's (judgments.ts `historicalStatus`); readMissionNodeDocumentStatus here is the node
// document half, which the missions route and the slice indexer's status sidecar both call, so the two surfaces read one rule.

import path from "node:path";
import { isScalar, parseDocument } from "yaml";
import { resolveNodeFile } from "../scope/node-file.js";
import { parseFrontmatter } from "./frontmatter.js";

/** Outbound port: the mission documents (manifest, node document) as the work tree holds them. */
export interface MissionStatusStore {
  /** Whether the document exists. */
  documentExists(documentPath: string): boolean;
  /** The document's text; throws when it cannot be read. */
  readDocument(documentPath: string): string;
  /** Replace (or create) the document with this text. */
  writeDocument(documentPath: string, text: string): void;
}

export const MISSION_MANIFEST = "mission.yaml";
const MISSION_COMPLETE = "complete";
const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---/;
const STATUS_LINE = /^[ \t]*status[ \t]*:[^\r\n]*$/m;

/** Mark the mission complete in its one status owner. Throws (writing nothing) when the manifest does not parse. */
export function completeMission(store: MissionStatusStore, missionPath: string): void {
  const manifestPath = path.join(missionPath, MISSION_MANIFEST);
  if (store.documentExists(manifestPath)) {
    store.writeDocument(manifestPath, manifestCompleted(store.readDocument(manifestPath)));
    return;
  }
  const resolved = resolveNodeFile({ exists: (p) => store.documentExists(p) }, missionPath);
  const documentPath = resolved ?? path.join(missionPath, "SPEC.md");
  store.writeDocument(documentPath, nodeDocumentCompleted(resolved ? store.readDocument(resolved) : ""));
}

/** The manifest with `metadata.status: complete`; its other fields and its comments are kept. */
function manifestCompleted(text: string): string {
  const document = parseDocument(text);
  const firstError = document.errors[0];
  if (firstError) throw firstError;
  const status = document.getIn(["metadata", "status"], true);
  if (isScalar(status)) status.value = MISSION_COMPLETE;
  else document.setIn(["metadata", "status"], MISSION_COMPLETE);
  return document.toString();
}

/** The node document with `status: complete` in its front matter, which it gains when it has none. */
function nodeDocumentCompleted(body: string): string {
  const fmMatch = body.match(FRONT_MATTER);
  if (!fmMatch) return `---\nstatus: ${MISSION_COMPLETE}\n---\n${body}`;
  const fmInner = fmMatch[1] ?? "";
  const newFm = STATUS_LINE.test(fmInner)
    ? fmInner.replace(STATUS_LINE, `status: ${MISSION_COMPLETE}`)
    : `${fmInner.trimEnd()}\nstatus: ${MISSION_COMPLETE}`;
  return body.replace(fmMatch[0], `---\n${newFm}\n---`);
}

/** The mission node document's front matter, or null when the mission has no node document. */
export function readMissionFrontmatter(store: Pick<MissionStatusStore, "documentExists" | "readDocument">, missionPath: string): Record<string, unknown> | null {
  const documentPath = resolveNodeFile({ exists: (p) => store.documentExists(p) }, missionPath);
  return documentPath ? parseFrontmatter(store.readDocument(documentPath)) : null;
}

/** The node document's `status` (raw string, no enum validation), or null when it has none or it is empty. Not the mission's status:
 *  mission.yaml metadata.status wins over it, so a caller composes `historicalStatus ?? readMissionNodeDocumentStatus(...)`. */
export function readMissionNodeDocumentStatus(store: Pick<MissionStatusStore, "documentExists" | "readDocument">, missionPath: string): string | null {
  const value = readMissionFrontmatter(store, missionPath)?.["status"];
  return typeof value === "string" && value.length > 0 ? value : null;
}
