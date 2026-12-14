import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { loadScoringConfig } from "../src/config.mjs";
import { parseEventsJsonl } from "../src/parser.mjs";
import { scoreEvents } from "../src/scorer.mjs";

const root = process.cwd();

describe("scoreEvents", () => {
  it("keeps all events with numeric weight >= minWeight including two-digit weights", () => {
    const config = loadScoringConfig(path.join(root, "config", "scoring.txt"));
    const events = parseEventsJsonl(path.join(root, "data", "sample-events.jsonl"));
    const result = scoreEvents(events, config);
    assert.deepEqual(result.ids, ["evt-2", "evt-3", "evt-4", "evt-5"]);
    assert.equal(result.totalWeight, 29);
  });

  it("respects numeric maxItems cap", () => {
    const events = [
      { id: "a", weight: "10" },
      { id: "b", weight: "11" },
      { id: "c", weight: "12" },
    ];
    const result = scoreEvents(events, { minWeight: "2", maxItems: "2" });
    assert.deepEqual(result.ids, ["a", "b"]);
    assert.equal(result.totalWeight, 21);
  });
});
