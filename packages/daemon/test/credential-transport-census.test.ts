import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("ships the hook transport generated from the same source as the daemon transport", () => {
  const root = resolve(import.meta.dirname, "../../..");
  expect(() => execFileSync(process.execPath, ["scripts/generate-credential-transport.mjs", "--check"], { cwd: root })).not.toThrow();
});

it("ships lexical declarations in the generated hook transport", async () => {
  const root = resolve(import.meta.dirname, "../../..");
  const output = "packages/daemon/assets/plugins/openrig-core/hooks/scripts/credential-transport.mjs";
  const text = await readFile(resolve(root, output), "utf8");
  expect(text).not.toMatch(/^\s*var\s/m);
});

it("runs the generated transport's deferred error and reason paths", () => {
  const root = resolve(import.meta.dirname, "../../..");
  const source = `
    import assert from "node:assert/strict";
    import { checkedLsofOutput, dominantReason, PeerUidUnverifiedError } from "./packages/daemon/assets/plugins/openrig-core/hooks/scripts/credential-transport.mjs";
    assert.throws(() => checkedLsofOutput({ status: 1, stderr: "", stdout: "" }), /inspection-nonzero/);
    assert.equal(dominantReason({ "ambiguous-socket": 2 }, "inspection-timeout"), "ambiguous-socket");
    const error = new PeerUidUnverifiedError("http://localhost", false, "inspection-unavailable");
    assert.equal(error.code, "ERR_CREDENTIAL_OWNER_UNVERIFIED");
  `;
  expect(() => execFileSync(process.execPath, ["--input-type=module", "-e", source], { cwd: root })).not.toThrow();
});
