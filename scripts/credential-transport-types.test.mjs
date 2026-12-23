// workspaces-oi4t.23.519.20: the generated hook transport carries the types of its TypeScript source as JSDoc, and nothing but comments is added.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import ts from "typescript";
import { codeWithoutComments, withSourceTypes } from "./credential-transport-types.mjs";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();

/**
 * Bundle TypeScript files the way the generator does, and hand the result to a check.
 * @param {Record<string, string>} files path under src to text; index.ts is the entry
 * @param {(bundle: { code: string, map: string, outputDirectory: string }) => void} check
 */
async function withBundle(files, check) {
  const root = mkdtempSync(join(tmpdir(), "openrig-transport-types-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, "src", path)), { recursive: true });
      writeFileSync(join(root, "src", path), text);
    }
    const outputDirectory = join(root, "out");
    const result = await build({ entryPoints: [join(root, "src/index.ts")], absWorkingDir: root, bundle: true, platform: "node", target: "node22", format: "esm", outfile: join(outputDirectory, "bundle.mjs"), sourcemap: "external", write: false });
    const code = result.outputFiles.find((file) => file.path.endsWith(".mjs"))?.text;
    const map = result.outputFiles.find((file) => file.path.endsWith(".map"))?.text;
    assert.ok(code !== undefined && map !== undefined);
    check({ code, map, outputDirectory });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const SOURCE = {
  "shapes.ts": "export interface Shape { readonly size: number }\n",
  "index.ts": `
import type { Socket } from "node:net";
import type { Shape } from "./shapes.js";
interface Hidden extends Shape { note?: string }
export function area(shape: Shape, scale = 1, extra?: number, ...rest: string[]): number { return shape.size * scale + (extra ?? 0) + rest.length; }
export function isHidden(value: unknown): value is Hidden { return typeof value === "object"; }
export function first<T extends Shape>({ size }: T, list: readonly T[]): T | undefined { return list[size]; }
export const double = (n: number): number => n * 2;
export const table: Record<string, (socket: Socket) => void> = { close: (socket) => { socket.end(); } };
export const tools = { half(n: number): number { return n / 2; }, third: (n: number): number => n / 3 };
export const listed: number[] = [3].map((n: number): number => n);
export const count = 3;
export class Box {
  readonly kind = "box";
  private readonly size: number;
  label?: string;
  constructor(size: number) { this.size = size; }
  static of(size: number): Box { return new Box(size); }
  read(): number { let total: number; total = this.size; return total; }
}
`,
};

test("every declared type of the source is written on the generated code", async () => {
  await withBundle(SOURCE, (bundle) => {
    const typed = withSourceTypes(bundle);
    for (const expected of [
      "/** @import { Shape } from \"../src/shapes.js\" */\n",
      "/** @import { Socket } from \"node:net\" */\n",
      "/** @typedef {Shape & { note?: string }} Hidden */\n",
      "/**\n * @param {Shape} shape\n * @param {number} [extra]\n * @param {string[]} rest\n * @returns {number}\n */\nfunction area(shape, scale = 1, extra, ...rest) {",
      "/**\n * @param {unknown} value\n * @returns {value is Hidden}\n */\nfunction isHidden(value) {",
      "/**\n * @template {Shape} T\n * @param {T} param0\n * @param {readonly T[]} list\n * @returns {T | undefined}\n */\nfunction first({ size }, list) {",
      "/**\n * @param {number} n\n * @returns {number}\n */\nvar double = (n) =>",
      "/** @type {Record<string, (socket: Socket) => void>} */\nvar table = {",
      "{ \n/**\n * @param {number} n\n * @returns {number}\n */\nhalf(n) {",
      "}, \n/**\n * @param {number} n\n * @returns {number}\n */\nthird: (n) =>",
      "[3].map(/** @param {number} n @returns {number} */ (n) =>",
      "\nvar count = 3;",
      "  /** @readonly */\n  kind = \"box\";",
      "  /** @type {number} */\n  size;",
      "  /** @type {string | undefined} */\n  label;",
      "  /** @param {number} size */\n  constructor(size) {",
      "    /** @type {number} */\n    let total;",
    ]) assert.ok(typed.includes(expected), `missing:\n${expected}\nin:\n${typed}`);
    assert.match(typed, /@returns \{Box\}/);
    assert.doesNotMatch(typed, /@import \{ Box \}/, "a class of the bundle is not the class of the source module");
  });
});

test("TypeScript reads every comment, also one that shares a line with code", async () => {
  await withBundle(SOURCE, (bundle) => {
    const file = ts.createSourceFile("bundle.mjs", withSourceTypes(bundle), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    /** @type {string[]} */
    const untyped = [];
    let functions = 0;
    /** @param {ts.Node} node */
    const visit = (node) => {
      // The socket parameter takes its type from the declared type of the table it is in.
      if (ts.isFunctionLike(node) && !node.getText().startsWith("(socket)")) {
        functions += 1;
        for (const parameter of node.parameters) if (!parameter.initializer && !ts.getJSDocType(parameter)) untyped.push(parameter.getText());
        if (!ts.isConstructorDeclaration(node) && !ts.getJSDocReturnType(node)) untyped.push(node.getText());
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    assert.deepEqual(untyped, []);
    assert.equal(functions, 10);
  });
});

test("only comments are added", async () => {
  await withBundle(SOURCE, (bundle) => {
    const typed = withSourceTypes(bundle);
    assert.notEqual(typed, bundle.code);
    assert.equal(codeWithoutComments(typed), codeWithoutComments(bundle.code));
    assert.notEqual(codeWithoutComments(typed.replace("n * 2", "n * 3")), codeWithoutComments(bundle.code));
  });
});

test("generated code that has no source declaration is refused, not left untyped", async () => {
  await withBundle(SOURCE, ({ code, map, outputDirectory }) => {
    assert.throws(() => withSourceTypes({ code: `${code}\nfunction added(value) { return value; }\n`, map, outputDirectory }), /No source declaration for generated line \d+: function added/);
    assert.throws(() => withSourceTypes({ code: `\n${code}`, map, outputDirectory }), /No source declaration/);
  });
});

test("a declaration the map does not reach is refused, not given the types of the one before it", async () => {
  await withBundle({ "index.ts": "export function one(a: number): number { return a; }\n" }, ({ outputDirectory }) => {
    // The one mapping leads from the name on the first generated line to the name in the source.
    const map = JSON.stringify({ version: 3, sources: ["../src/index.ts"], names: [], mappings: "SAAgB" });
    const one = "function one(a) { return a; }\n";
    assert.match(withSourceTypes({ code: one, map, outputDirectory }), /@param \{number\} a/);
    assert.throws(() => withSourceTypes({ code: `${one}function two(b) { return b; }\n`, map, outputDirectory }), /No source declaration for generated line 2: function two/);
  });
});

test("a type whose text would end its comment and become code is refused", async () => {
  await withBundle({ "index.ts": "export function one(a: \"*/ var injected = 1; /*\"): string { return a; }\n" }, (bundle) => {
    assert.throws(() => withSourceTypes(bundle), /Writing the types changed the generated code/);
  });
});

test("a function whose parameters differ from its source is refused", async () => {
  await withBundle(SOURCE, ({ code, map, outputDirectory }) => {
    assert.throws(() => withSourceTypes({ code: code.replace("isHidden(value)", "isHidden(value, more)"), map, outputDirectory }), /Generated parameters differ from their source/);
  });
});

test("two source types with one name are refused", async () => {
  await withBundle({
    "other.ts": "interface Row { b: string }\nexport function other(row: Row): string { return row.b; }\n",
    "index.ts": "export * from \"./other.js\";\ninterface Row { a: number }\nexport function own(row: Row): number { return row.a; }\n",
  }, (bundle) => { assert.throws(() => withSourceTypes(bundle), /Two source types share the name Row/); });
});
