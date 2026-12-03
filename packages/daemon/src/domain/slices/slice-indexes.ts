import type { SliceRecord } from "./slice-indexer.js";

/** The slice question needed by the project detail route and projector. */
export interface SliceIndex {
  get(name: string, missionId?: string | null): SliceRecord | null;
}

/** Index the slices belonging to one selected project and mission. */
export interface SliceIndexes {
  forProject(scope: { slicesRoot: string; projectId: string; missionId: string }): SliceIndex;
}
