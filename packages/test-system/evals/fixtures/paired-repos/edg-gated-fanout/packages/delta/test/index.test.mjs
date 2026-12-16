import assert from "node:assert/strict";
import { it } from "node:test";
import { pad } from "../src/index.mjs";

it("pads to width", () => assert.equal(pad(7, 3), "007"));
