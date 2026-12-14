import { expect, it } from "vitest";
import { fixtureOptionalText } from "./helpers/fixture-optional-text.js";

it("preserves null, undefined, empty and ordinary fixture text", () => {
  expect([fixtureOptionalText(null), fixtureOptionalText(undefined), fixtureOptionalText(""), fixtureOptionalText("failure")])
    .toEqual(["null", "undefined", "", "failure"]);
});
