import { expect, it } from "vitest";
import { requiredFixturePid } from "./helpers/required-fixture-pid.js";

it.each([
  "fixture child did not start",
  "fixture process did not start",
  "auth child pid missing",
  "probe process ids missing",
  "original stub pid missing",
])("refuses an absent PID: %s", (failure) => {
  expect(() => requiredFixturePid(undefined, failure)).toThrow(failure);
  expect(requiredFixturePid(123, failure)).toBe(123);
});
