import { expect, it } from "vitest";
import { classificationSources } from "../src/domain/classification-sources.js";
import type { ProjectReader } from "../src/domain/workspace/ports.js";
import type { FileReader } from "../src/domain/files/ports.js";
import type { StreamStore } from "../src/domain/stream-store.js";
import { nodeId } from "../src/domain/node-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { instantOf } from "../src/domain/time-values.js";
import { stubOf } from "./helpers/tmux-stub.js";

it("records classification source observation from its required wall clock", () => {
  const observedAt = "2001-02-03T04:05:06.000Z";
  const occupant = { nodeId: nodeId("node-1"), rigId: rigId("rig-1"), session: "classifier@rig-1", generation: "gen-1" };
  const sources = classificationSources(
    stubOf<ProjectReader & Pick<FileReader, "facts">>({ exists: () => false }),
    { candidatesFor: () => [], rosterSessions: () => [] },
    { id: "project-1", name: "Project", root: "/project", sourcePath: null, missionsRoot: "/project/missions" },
    occupant,
    stubOf<StreamStore>({ list: () => [] }),
    () => "",
    { now: () => instantOf(new Date(observedAt)) },
  );
  expect(sources.observedAt).toBe(observedAt);
});
