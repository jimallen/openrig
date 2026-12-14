import { expect, it } from "vitest";
import { fixtureNumberText } from "./helpers/fixture-number-text.js";

it("keeps absent and numeric fixture values distinct", () => {
  expect([fixtureNumberText(null), fixtureNumberText(undefined), fixtureNumberText(0), fixtureNumberText(-2)])
    .toEqual(["null", "undefined", "0", "-2"]);
});
