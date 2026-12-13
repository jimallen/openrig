import { expect, it } from "vitest";
import { formatCliError } from "../src/cli-error.js";

it("keeps URL userinfo out of the shared CLI error document", () => {
  const error = new Error("request to https://alice:synthetic-secret-e9nvl@host.invalid:7433 failed");
  const formatted = formatCliError(error);
  expect(formatted.error.message).toContain("host.invalid:7433");
  expect(JSON.stringify(formatted)).not.toContain("synthetic-secret-e9nvl");
});
