import assert from "node:assert/strict";
import { it } from "node:test";
import { initials } from "../src/index.mjs";

it("takes initials", () => assert.equal(initials("ada lovelace"), "AL"));
