import type { SliceIndexer } from "./slice-indexer.js";

/** Index the slices belonging to one selected project and mission. */
export interface SliceIndexes {
  forProject(scope: { slicesRoot: string; projectId: string; missionId: string }): SliceIndexer;
}
