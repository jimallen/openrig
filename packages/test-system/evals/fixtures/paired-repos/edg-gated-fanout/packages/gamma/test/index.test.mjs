import assert from "node:assert/strict";
import { it } from "node:test";
import { chunk } from "../src/index.mjs";

it("chunks evenly", () => assert.deepEqual(chunk([1, 2, 3, 4], 2), [[1, 2], [3, 4]]));
it("keeps a short tail", () => assert.deepEqual(chunk([1, 2, 3], 2), [[1, 2], [3]]));
