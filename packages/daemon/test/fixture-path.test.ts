import { expect, it } from "vitest";
import { fixturePath } from "./helpers/fixture-path.js";

it("keeps missing and present inherited PATH values distinct", () => {
  expect(fixturePath("/fixture", ":", undefined)).toBe("/fixture:undefined");
  expect(fixturePath("/fixture", ":", "/bin")).toBe("/fixture:/bin");
});
