import { strict as assert } from "node:assert";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// The shared options reach every extending project; the compiler tests their effects.
const config = ts.readConfigFile(fileURLToPath(new URL("../tsconfig.base.json", import.meta.url)), ts.sys.readFile);
assert.equal(config.error, undefined);
const expected = {
  noUnusedLocals: true,
  noUnusedParameters: true,
  noImplicitReturns: true,
  noImplicitOverride: true,
  noFallthroughCasesInSwitch: true,
  allowUnusedLabels: false,
  allowUnreachableCode: false,
  erasableSyntaxOnly: true,
};
for (const [option, value] of Object.entries(expected)) {
  test(`shared TypeScript config enables ${option}`, () => {
    assert.equal(config.config.compilerOptions[option], value);
  });
}
