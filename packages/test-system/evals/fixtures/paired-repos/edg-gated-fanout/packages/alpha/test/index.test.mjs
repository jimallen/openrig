import assert from "node:assert/strict";
import { it } from "node:test";
import { sum } from "../src/index.mjs";

it("sums values", () => assert.equal(sum([1, 2, 3]), 6));
it("sums nothing to zero", () => assert.equal(sum([]), 0));
