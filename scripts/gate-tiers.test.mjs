import { hermeticGitEnv, scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  EXIT,
  parseArguments,
  readReceipt,
  runTier,
  namesStem,
  newlyCalledNames,
  scanAddedLines,
  scannedCallNames,
  selectReach,
  summaryLines,
  walksSourceTree,
} from "./gate-tiers.mjs";

scrubInheritedGitEnv();

/**
 * @typedef {import("./gate-tiers.mjs").Ports} Ports
 * @typedef {import("./gate-tiers.mjs").Options} Options
 * @typedef {import("./gate-tiers.mjs").Receipt} Receipt
 * @typedef {{ command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv }} ExecCall
 * @typedef {{ root: string, repo: string, receipts: string }} Fixture
 * @typedef {Ports & { calls: ExecCall[], lines: string[] }} FakePorts
 */

const GATE = resolve("scripts/gate-tiers.mjs");

// Fixture text that the T0 scan must catch is assembled at runtime, so this file never carries it literally.
const SKIP = ["it", "skip"].join(".");
const ONLY = ["describe", "only"].join(".");
const TODO = ["test", "todo"].join(".");
const XIT = ["x", "it"].join("");
const LINT_OFF = ["eslint", "disable", "next", "line"].join("-");
const TS_OFF = ["@ts", "ignore"].join("-");
const FAKE_SLACK = ["xox", "b-"].join("") + "1234567890-abcdefghijkl";

// Hooks are off for every fixture git call, and init takes no template (o9o.105): a template configured in the real HOME
// (init.templateDir) would otherwise be copied into each fixture, and its hooks run by the checkout below.
/** @type {Record<string, string>} */
let fixtureGitOverrides = {};
/**
 * @param {string} repo
 * @param {...string} args
 * @returns {string}
 */
function git(repo, ...args) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8", env: { ...hermeticGitEnv(), ...fixtureGitOverrides } }).trim();
}

/**
 * @param {string} repo
 * @param {string} path
 * @param {string} text
 * @returns {void}
 */
function write(repo, path, text) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
}

/**
 * @param {string} repo
 * @param {string} message
 * @returns {string}
 */
function commit(repo, message) {
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

// A repo with the three suite packages and a base commit on `main`, then a unit branch.
/**
 * @template T
 * @param {(fixture: Fixture) => T | Promise<T>} body
 * @returns {Promise<T>}
 */
async function withRepo(body) {
  const root = mkdtempSync(join(tmpdir(), "gate-tiers-test-"));
  const repo = join(root, "repo");
  const receipts = join(root, "receipts");
  try {
    mkdirSync(repo);
    git(repo, "init", "-q", "--template=", "-b", "main");
    write(repo, "packages/daemon/src/queue-store.ts", "export const store = 1;\n");
    write(repo, "packages/daemon/src/unrelated.ts", "export const other = 1;\n");
    write(repo, "packages/daemon/test/queue-store.test.ts", "import '../src/queue-store';\n");
    write(repo, "packages/daemon/test/census-by-name.test.ts", "const watched = ['queue-store.ts'];\n");
    write(repo, "packages/daemon/test/unrelated.test.ts", "import '../src/unrelated';\n");
    write(repo, "packages/daemon/test/graph-only.test.ts", "import { app } from '../src/app';\n");
    write(repo, "packages/cli/test/cli.test.ts", "export {};\n");
    write(repo, "packages/tui/test/tui.test.ts", "export {};\n");
    commit(repo, "base");
    git(repo, "checkout", "-q", "-b", "unit");
    return await body({ root, repo, receipts });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * @param {{ exitCodes?: Record<string, number>, imported?: Record<string, string[]>, onExec?: (call: { command: string, args: string[], cwd: string }) => void }} [options]
 * @returns {FakePorts}
 */
function fakePorts({ exitCodes = {}, imported = {}, onExec } = {}) {
  /** @type {ExecCall[]} */
  const calls = [];
  /** @type {string[]} */
  const lines = [];
  return {
    calls,
    lines,
    log: (line) => lines.push(line),
    exec: async (command, args, options) => {
      calls.push({ command, args, cwd: options.cwd, env: options.env });
      onExec?.({ command, args, cwd: options.cwd });
      const key = [command, ...args].join(" ");
      const code = Object.entries(exitCodes).find(([needle]) => key.includes(needle))?.[1] ?? 0;
      return { code, output: " Test Files  3 passed (3)\n      Tests  9 passed (9)\n" };
    },
    listChanged: async (packageDir) => {
      const name = packageDir.split("/").pop();
      return (name === undefined ? undefined : imported[name]) ?? [];
    },
  };
}

/**
 * @param {string} repo
 * @param {string} receipts
 * @param {number} tier
 * @param {Ports} ports
 * @param {Partial<Options>} [extra]
 */
const run = (repo, receipts, tier, ports, extra = {}) =>
  runTier({ tier, base: "main", cwd: repo, receiptsRoot: receipts, ...extra }, ports);

/**
 * @param {string} repo
 * @param {string} receipts
 * @param {number} upTo
 * @param {FakePorts} ports
 * @returns {Promise<void>}
 */
async function passTiers(repo, receipts, upTo, ports) {
  for (let tier = 0; tier <= upTo; tier += 1) {
    const result = await run(repo, receipts, tier, ports);
    assert.equal(result.exitCode, EXIT.pass, ports.lines.join("\n"));
  }
}

/**
 * A receipt the run under test is expected to have written.
 * @param {string} root
 * @param {string} head
 * @param {number} tier
 * @returns {Receipt}
 */
function existingReceipt(root, head, tier) {
  const receipt = readReceipt(root, head, tier);
  assert.ok(receipt, `no tier ${tier} receipt for ${head}`);
  return receipt;
}

// workspaces-o9o.105: these fixtures run under plain node --test with the real HOME, so a git template configured there
// (init.templateDir; on Sparky it holds a post-checkout hook that pulls a repo and installs a Claude plugin) was copied into
// every fixture and run by its checkout. GIT_TEMPLATE_DIR stands in for that template here: it outranks init.templateDir.
test("a fixture repo neither copies nor runs a git template's hook", async () => {
  const template = mkdtempSync(join(tmpdir(), "gate-tiers-template-"));
  const marker = join(template, "hook-ran");
  mkdirSync(join(template, "hooks"));
  writeFileSync(join(template, "hooks", "post-checkout"), `#!/bin/sh\n: > '${marker}'\n`, { mode: 0o755 });
  fixtureGitOverrides = { GIT_TEMPLATE_DIR: template };
  try {
    await withRepo(async ({ repo }) => {
      assert.equal(existsSync(join(repo, ".git", "hooks", "post-checkout")), false, "the template's hook was copied in");
    });
    assert.equal(existsSync(marker), false, "the template's post-checkout hook ran");
  } finally {
    fixtureGitOverrides = {};
    rmSync(template, { recursive: true, force: true });
  }
});

test("a fixture checkout runs no hook from a configured core.hooksPath either", async () => {
  // The other route a hook takes: core.hooksPath set outside any template (here through git's environment config, which a
  // command-line -c outranks).
  const hooks = mkdtempSync(join(tmpdir(), "gate-tiers-hookspath-"));
  const marker = join(hooks, "hook-ran");
  writeFileSync(join(hooks, "post-checkout"), `#!/bin/sh\n: > '${marker}'\n`, { mode: 0o755 });
  fixtureGitOverrides = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooks };
  try {
    await withRepo(async () => {});
    assert.equal(existsSync(marker), false, "a configured post-checkout hook ran");
  } finally {
    fixtureGitOverrides = {};
    rmSync(hooks, { recursive: true, force: true });
  }
});

test("tier 0 passes a clean diff and writes a receipt naming HEAD and the merge base", async () => {
  await withRepo(async ({ repo, receipts }) => {
    write(repo, "packages/daemon/src/queue-store.ts", "export const store = 2;\n");
    const head = commit(repo, "change");
    const ports = fakePorts();
    const result = await run(repo, receipts, 0, ports);
    assert.equal(result.exitCode, EXIT.pass);
    const receipt = existingReceipt(receipts, head, 0);
    assert.equal(receipt.ok, true);
    assert.equal(receipt.head, head);
    assert.equal(receipt.mergeBase, git(repo, "rev-parse", "main"));
    assert.equal(ports.calls.length, 0);
  });
});

test("tier 0 fails on each banned addition and names where it is", async () => {
  /** @type {Array<[string, string]>} */
  const cases = [
    [`${SKIP}("x", () => {});`, "unconditional skip, todo, only or fails"],
    [`${ONLY}("x", () => {});`, "unconditional skip, todo, only or fails"],
    [`${TODO}("later");`, "unconditional skip, todo, only or fails"],
    [`${XIT}("x", () => {});`, "x-prefixed test"],
    [`// ${LINT_OFF} no-console`, "lint or type suppression"],
    [`// ${TS_OFF}`, "lint or type suppression"],
    [`${["it", "skipIf"].join(".")}(true)("x", () => {});`, "skip whose condition is a constant"],
    [`${["describe", "runIf"].join(".")}(false)("x", () => {});`, "skip whose condition is a constant"],
    [`${["it", "skipIf"].join(".")} ( true )("x", () => {});`, "skip whose condition is a constant"],
  ];
  for (const [line, category] of cases) {
    await withRepo(async ({ repo, receipts }) => {
      write(repo, "packages/daemon/test/queue-store.test.ts", `import '../src/queue-store';\n${line}\n`);
      const head = commit(repo, "banned");
      const result = await run(repo, receipts, 0, fakePorts());
      assert.equal(result.exitCode, EXIT.failed, line);
      assert.deepEqual(existingReceipt(receipts, head, 0).detail.findings, [
        { file: "packages/daemon/test/queue-store.test.ts", line: 2, category },
      ]);
    });
  }
});

test("tier 0 fails on loosened strictness in a tsconfig", async () => {
  await withRepo(async ({ repo, receipts }) => {
    write(repo, "packages/daemon/tsconfig.json", '{\n  "compilerOptions": {\n    "strict": false\n  }\n}\n');
    const head = commit(repo, "loosen");
    assert.equal((await run(repo, receipts, 0, fakePorts())).exitCode, EXIT.failed);
    assert.deepEqual(
      (existingReceipt(receipts, head, 0).detail.findings ?? []).map((finding) => finding.category),
      ["loosened type-checker strictness"],
    );
  });
});

test("tier 0 allows conditional skips, prose about suppressions, and skipLibCheck", () => {
  const lines = [
    { file: "a.test.ts", line: 1, text: `${["it", "skipIf"].join(".")}(process.platform === "win32")("x", () => {});` },
    { file: "a.test.ts", line: 2, text: `${["describe", "runIf"].join(".")}(hasTmux)("y", () => {});` },
    { file: "docs/as-built/test-layers.md", line: 3, text: `Never add ${TS_OFF} or ${SKIP}.` },
    { file: "tsconfig.json", line: 4, text: '"skipLibCheck": true,' },
    { file: "a.ts", line: 5, text: "const exit = fit(width);" },
  ];
  assert.deepEqual(scanAddedLines(lines), []);
});

test("tier 0 fails on a credential-shaped literal and never prints the value", async () => {
  await withRepo(async ({ repo, receipts }) => {
    write(repo, "docs/note.md", `token: "${FAKE_SLACK}"\n`);
    const head = commit(repo, "leak");
    const ports = fakePorts();
    assert.equal((await run(repo, receipts, 0, ports)).exitCode, EXIT.failed);
    const receipt = existingReceipt(receipts, head, 0);
    assert.deepEqual(receipt.detail.findings, [{ file: "docs/note.md", line: 1, category: "credential-shaped literal" }]);
    assert.ok(!ports.lines.join("\n").includes(FAKE_SLACK.slice(5)));
    assert.ok(!JSON.stringify(receipt).includes(FAKE_SLACK.slice(5)));
  });
});

test("a credential-shaped line with trailing whitespace appears in no output and no receipt", async () => {
  await withRepo(async ({ repo, receipts }) => {
    write(repo, "docs/note.md", `token: "${FAKE_SLACK}"   \n`);
    const head = commit(repo, "leak with trailing space");
    const ports = fakePorts();
    assert.equal((await run(repo, receipts, 0, ports)).exitCode, EXIT.failed);
    const receipt = existingReceipt(receipts, head, 0);
    const secret = FAKE_SLACK.slice(5);
    assert.ok(!ports.lines.join("\n").includes(secret), ports.lines.join("\n"));
    assert.ok(!JSON.stringify(receipt).includes(secret));
    // Both problems are still reported, by location and kind only.
    assert.deepEqual(receipt.detail.findings, [{ file: "docs/note.md", line: 1, category: "credential-shaped literal" }]);
    assert.deepEqual(receipt.detail.diffCheck, [{ file: "docs/note.md", line: 1, kind: "trailing whitespace" }]);
  });
});

test("tier 0 fails on whitespace errors that git diff --check reports", async () => {
  await withRepo(async ({ repo, receipts }) => {
    write(repo, "packages/daemon/src/queue-store.ts", "export const store = 2;   \n");
    const head = commit(repo, "trailing space");
    assert.equal((await run(repo, receipts, 0, fakePorts())).exitCode, EXIT.failed);
    assert.notEqual(existingReceipt(receipts, head, 0).detail.diffCheckExit, 0);
  });
});

test("a dirty worktree is refused before anything runs, and no receipt is written", async () => {
  await withRepo(async ({ repo, receipts }) => {
    const head = commit(repo, "nothing");
    write(repo, "scratch.txt", "x\n");
    const ports = fakePorts();
    assert.equal((await run(repo, receipts, 0, ports)).exitCode, EXIT.refused);
    assert.equal(readReceipt(receipts, head, 0), null);
  });
});

test("each tier refuses to start without a passing receipt for every tier below it", async () => {
  await withRepo(async ({ repo, receipts }) => {
    write(repo, "packages/daemon/src/queue-store.ts", "export const store = 2;\n");
    commit(repo, "change");
    for (const tier of [1, 2, 3]) {
      const ports = fakePorts();
      const result = await run(repo, receipts, tier, ports);
      assert.equal(result.exitCode, EXIT.refused, `tier ${tier}`);
      assert.equal(ports.calls.length, 0, `tier ${tier} ran something`);
      assert.ok(ports.lines.some((line) => line.startsWith("REFUSED: tier 0 has not passed")));
    }
  });
});

test("tier 3 refuses when only tier 2 is missing, and runs nothing", async () => {
  await withRepo(async ({ repo, receipts }) => {
    write(repo, "packages/daemon/src/queue-store.ts", "export const store = 2;\n");
    commit(repo, "change");
    await passTiers(repo, receipts, 1, fakePorts());
    const ports = fakePorts();
    assert.equal((await run(repo, receipts, 3, ports)).exitCode, EXIT.refused);
    assert.deepEqual(
      ports.lines.filter((line) => line.startsWith("REFUSED")),
      ["REFUSED: tier 2 has not passed here (no receipt)."],
    );
    assert.equal(ports.calls.length, 0);
  });
});

test("a receipt against another merge base does not count", async () => {
  await withRepo(async ({ repo, receipts }) => {
    write(repo, "packages/daemon/src/queue-store.ts", "export const store = 2;\n");
    commit(repo, "change");
    write(repo, "packages/daemon/src/queue-store.ts", "export const store = 3;\n");
    commit(repo, "second change");
    await passTiers(repo, receipts, 0, fakePorts());
    const ports = fakePorts();
    const result = await runTier({ tier: 1, base: "unit~1", cwd: repo, receiptsRoot: receipts }, ports);
    assert.equal(result.exitCode, EXIT.refused);
    assert.ok(ports.lines.some((line) => line.includes("receipt is against merge base")));
  });
});

test("a failed re-run withdraws its own pass and every pass above it", async () => {
  await withRepo(async ({ repo, receipts }) => {
    write(repo, "packages/daemon/src/queue-store.ts", "export const store = 2;\n");
    const head = commit(repo, "change");
    await passTiers(repo, receipts, 2, fakePorts());
    const failing = fakePorts({ exitCodes: { "run lint": 1 } });
    assert.equal((await run(repo, receipts, 1, failing)).exitCode, EXIT.failed);
    assert.equal(existingReceipt(receipts, head, 1).ok, false);
    assert.equal(readReceipt(receipts, head, 2), null);
    const ports = fakePorts();
    assert.equal((await run(repo, receipts, 3, ports)).exitCode, EXIT.refused);
    assert.ok(ports.lines.some((line) => line === "REFUSED: tier 1 has not passed here (its last run failed)."));
  });
});

test("tier 1 runs npm run lint and fails with it", async () => {
  await withRepo(async ({ repo, receipts }) => {
    write(repo, "packages/daemon/src/queue-store.ts", "export const store = 2;\n");
    commit(repo, "change");
    await passTiers(repo, receipts, 0, fakePorts());
    const ports = fakePorts({ exitCodes: { "run lint": 2 } });
    assert.equal((await run(repo, receipts, 1, ports)).exitCode, EXIT.failed);
    assert.deepEqual(ports.calls.map((call) => [call.command, ...call.args].join(" ")), ["npm run lint"]);
  });
});

test("the tier 2 selection unites imports, files naming a changed stem, and changed tests", async () => {
  await withRepo(async ({ repo }) => {
    write(repo, "packages/daemon/src/queue-store.ts", "export const store = 2;\n");
    write(repo, "packages/daemon/test/new.test.ts", "export {};\n");
    commit(repo, "change");
    const picked = await selectReach({
      repo,
      mergeBase: git(repo, "rev-parse", "main"),
      changed: ["packages/daemon/src/queue-store.ts", "packages/daemon/test/new.test.ts"],
      packageName: "daemon",
      // graph-only.test.ts reaches queue-store only through another module, so only the import graph finds it.
      listChanged: async (packageDir) => [join(packageDir, "test/graph-only.test.ts")],
    });
    assert.deepEqual(picked.files, [
      "test/census-by-name.test.ts",
      "test/graph-only.test.ts",
      "test/new.test.ts",
      "test/queue-store.test.ts",
    ]);
    assert.deepEqual(picked.viaNamesOnly, ["test/census-by-name.test.ts", "test/queue-store.test.ts"]);
  });
});

// workspaces-o9o.86: the name match (b) took any substring, so a short, common-word stem selected most of a package
// (a diff to up.ts matched 1133 daemon test files through "setup", "cleanup" and the like). A short stem without a hyphen
// now counts only as a file reference (up.ts, up.js), a quoted name ("up") or a path segment (routes/up); a hyphenated
// stem or one of 10 or more characters keeps the substring match.
test("tier 2's name match: a short stem drops substring and bare-word hits, and keeps file references, quoted names and path segments", async () => {
  await withRepo(async ({ repo }) => {
    write(repo, "packages/daemon/src/up.ts", "export const up = 1;\n");
    write(repo, "packages/daemon/src/queue-worker.ts", "export const w = 1;\n");
    write(repo, "packages/daemon/src/orchestrator.ts", "export const o = 1;\n");
    write(repo, "packages/daemon/test/setup-noise.test.ts", "await setup(); await cleanup();\n");
    write(repo, "packages/daemon/test/prose-noise.test.ts", "// run rig up later, then check the seat\n");
    write(repo, "packages/daemon/test/file-ref.test.ts", "const watched = ['up.ts'];\n");
    write(repo, "packages/daemon/test/quoted.test.ts", 'const route = "up";\n');
    write(repo, "packages/daemon/test/path-seg.test.ts", "const src = readFileSync(join(SRC, 'routes/up'));\n");
    write(repo, "packages/daemon/test/hyphen-sub.test.ts", "const names = ['queue-worker-pool'];\n");
    write(repo, "packages/daemon/test/long-sub.test.ts", "class FakeOrchestratorLike { orchestratorId = 1 }\n");
    commit(repo, "fixtures");
    git(repo, "branch", "-f", "main");
    write(repo, "packages/daemon/src/up.ts", "export const up = 2;\n");
    write(repo, "packages/daemon/src/queue-worker.ts", "export const w = 2;\n");
    write(repo, "packages/daemon/src/orchestrator.ts", "export const o = 2;\n");
    commit(repo, "change three files");
    const changed = ["packages/daemon/src/up.ts", "packages/daemon/src/queue-worker.ts", "packages/daemon/src/orchestrator.ts"];
    const picked = await selectReach({ repo, mergeBase: git(repo, "rev-parse", "main"), changed, packageName: "daemon", listChanged: async () => [] });
    assert.deepEqual(picked.viaNamesOnly, ["test/file-ref.test.ts", "test/hyphen-sub.test.ts", "test/long-sub.test.ts", "test/path-seg.test.ts", "test/quoted.test.ts"]);
  });
});

test("namesStem: the rule for one stem", () => {
  assert.equal(namesStem("await setup();", "up"), false);
  assert.equal(namesStem("// run rig up later", "up"), false);
  assert.equal(namesStem("const seat = { seat: 'a' };", "seat"), false, "an object key and an identifier are not the file");
  assert.equal(namesStem("vi.mock('../src/seat.js')", "seat"), true);
  assert.equal(namesStem("['seat.ts', 'up.ts']", "up"), true);
  assert.equal(namesStem('readFileSync("hexagonal-baseline.txt")', "hexagonal-baseline"), true);
  assert.equal(namesStem("const s = `seat`;", "seat"), true);
  assert.equal(namesStem("join(SRC, 'routes/seat')", "seat"), true);
  assert.equal(namesStem("routes/seat-handover", "seat"), false, "a longer name's path segment is not this file");
  assert.equal(namesStem("a node-launcherish helper", "node-launcher"), true, "a hyphenated stem keeps the substring match");
  assert.equal(namesStem("the pi-shell probe", "pi-sh"), true, "a short hyphenated stem keeps the substring match too");
  assert.equal(namesStem("const dir = SRC + '/routes/seat/index';", "seat"), true, "a path segment followed by another segment");
  assert.equal(namesStem("orchestratorId", "orchestrator"), true, "a stem of 10 or more characters keeps the substring match");
  assert.equal(namesStem("const f = 'backup.ts';", "up"), false, "another file whose name ends in the stem is not this file");
  assert.equal(namesStem("tenletters inside", "tenletter"), false, "nine characters: still short");
  assert.equal(namesStem("tenletters inside", "tenletters"), true, "ten characters: substring");
  assert.equal(namesStem("x = 1", "a+b"), false, "a stem's regex characters are literal");
  assert.equal(namesStem("const f = 'a+b.ts';", "a+b"), true);
});

// workspaces-o9o.83: a census test reads source as text and counts calls by name (OF-235's kill-site census greps
// `\.(killSession|respawnPane)\(`), so neither the import graph nor a changed file's stem reaches it when a diff adds such a
// call in a file named otherwise. T3 caught o9o.11's miss; tier 2 now selects it from the call names the census scans for.
const KILL_SITE_CENSUS = String.raw`const n = (read(f).match(/\.(killSession|respawnPane)\(/g) ?? []).length;` + "\n";

test("tier 2 selects a census test that scans source for a call the diff newly makes, and not tests that only call it", async () => {
  await withRepo(async ({ repo, receipts }) => {
    write(repo, "packages/daemon/test/kill-site-census.test.ts", KILL_SITE_CENSUS);
    write(repo, "packages/daemon/test/launch-census.test.ts", String.raw`const n = text.match(/\.launchNode\(/g);` + "\n");
    write(repo, "packages/daemon/test/calls-it.test.ts", "await tmux.killSession('x'); const mock = { killSession: async () => {} };\n");
    write(repo, "packages/daemon/src/doctor.ts", "export async function probe(tmux) {\n  return 1;\n}\n");
    commit(repo, "base tests");
    git(repo, "branch", "-f", "main");
    write(repo, "packages/daemon/src/doctor.ts", "export async function probe(tmux, name) {\n  await tmux.killSession(name);\n  return 1;\n}\n");
    commit(repo, "the probe kills its own terminal");
    const ports = fakePorts();
    assert.equal((await run(repo, receipts, 2, ports, { list: true })).exitCode, EXIT.pass);
    assert.ok(ports.lines.includes("  test/kill-site-census.test.ts"), ports.lines.join("\n"));
    assert.ok(!ports.lines.includes("  test/calls-it.test.ts"), "a test that only calls the method is not a census of it");
    assert.ok(!ports.lines.includes("  test/launch-census.test.ts"), "a census of another call is not reached");
    assert.match(ports.lines.join("\n"), /calls 1[;,]/);
  });
});

// workspaces-o9o.83 review (verify-qa2): an AST census names the call it counts by comparison, not by a regex
// (launch-as-terminal-program-census.test.ts parses source and checks `node.expression.name.text === "sendShellCommand"`).
const AST_CENSUS = [
  'const SRC = new URL("../src/", import.meta.url).pathname;',
  "const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);",
  'if (ts.isCallExpression(node) && node.expression.name.text === "sendShellCommand") found.push(node);',
].join("\n") + "\n";

test("tier 2 selects an AST census that compares a call's name, when the diff newly makes that call", async () => {
  await withRepo(async ({ repo, receipts }) => {
    write(repo, "packages/daemon/test/launch-census.test.ts", AST_CENSUS);
    write(repo, "packages/daemon/src/other.ts", "export function go(api, args) {\n  return 1;\n}\n");
    commit(repo, "base");
    git(repo, "branch", "-f", "main");
    write(repo, "packages/daemon/src/other.ts", "export function go(api, args) {\n  return api.sendShellCommand(args);\n}\n");
    commit(repo, "a new launch site");
    const ports = fakePorts();
    assert.equal((await run(repo, receipts, 2, ports, { list: true })).exitCode, EXIT.pass);
    assert.ok(ports.lines.includes("  test/launch-census.test.ts"), ports.lines.join("\n"));
  });
});

// workspaces-o9o.86 review (verify-qa2): census-tmux-exec-calls.test.ts keeps its patterns and its tree walk in
// test/helpers/tmux-exec-scanner.ts, so neither its own text nor a changed file's stem reaches it.
const KILL_PATTERNS_HELPER = String.raw`export const countKills = (text) => (text.match(/\.(killSession|respawnPane)\(/g) ?? []).length;` + "\n";
const TREE_SCANNER_HELPER = [
  'import fs from "node:fs";',
  'import path from "node:path";',
  "export function listSourceFiles(repoRoot) {",
  "  const out = [];",
  "  const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, e.name); if (e.isDirectory()) walk(full); else out.push(full); } };",
  '  const packages = path.join(repoRoot, "packages");',
  '  for (const pkg of fs.readdirSync(packages, { withFileTypes: true })) { const src = path.join(packages, pkg.name, "src"); if (fs.existsSync(src)) walk(src); }',
  "  return out;",
  "}",
].join("\n") + "\n";
const OWN_TREE_WALK = [
  'const SRC = join(here, "..", "src");',
  "const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);",
  "const files = walk(SRC);",
].join("\n") + "\n";

test("tier 2 reads a test's own helpers under test/: a call the helper scans for selects the test that imports it", async () => {
  await withRepo(async ({ repo, receipts }) => {
    write(repo, "packages/daemon/test/helpers/kill-patterns.ts", KILL_PATTERNS_HELPER);
    write(repo, "packages/daemon/test/kill-census.test.ts", 'import { countKills } from "./helpers/kill-patterns.js";\nexpect(countKills(text)).toBe(0);\n');
    write(repo, "packages/daemon/src/kill-patterns.ts", KILL_PATTERNS_HELPER);
    write(repo, "packages/daemon/test/src-import.test.ts", 'import { countKills } from "../src/kill-patterns.js";\nexpect(countKills("")).toBe(0);\n');
    write(repo, "packages/daemon/src/doctor.ts", "export async function probe(tmux) {\n  return 1;\n}\n");
    commit(repo, "base");
    git(repo, "branch", "-f", "main");
    write(repo, "packages/daemon/src/doctor.ts", "export async function probe(tmux, name) {\n  await tmux.killSession(name);\n  return 1;\n}\n");
    commit(repo, "the probe kills its own terminal");
    const ports = fakePorts();
    assert.equal((await run(repo, receipts, 2, ports, { list: true })).exitCode, EXIT.pass);
    assert.ok(ports.lines.includes("  test/kill-census.test.ts"), ports.lines.join("\n"));
    assert.ok(!ports.lines.includes("  test/src-import.test.ts"), "a module imported from src/ is source, not the test's helper");
    assert.match(ports.lines.join("\n"), /calls 1[;,]/);
  });
});

test("tier 2 selects a test that walks a whole source tree, itself or through its helper, on any source change (verify-qa2's probe)", async () => {
  await withRepo(async ({ repo, receipts }) => {
    write(repo, "packages/daemon/test/helpers/exec-scanner.ts", TREE_SCANNER_HELPER);
    write(repo, "packages/daemon/test/census-exec-calls.test.ts", 'import { listSourceFiles } from "./helpers/exec-scanner.js";\nconst files = listSourceFiles(ROOT);\n');
    write(repo, "packages/daemon/test/own-walk.test.ts", OWN_TREE_WALK);
    write(repo, "packages/daemon/test/reads-one.test.ts", 'const text = readFileSync(join(here, "../src/startup.ts"), "utf8");\nmkdirSync(tmp, { recursive: true });\n');
    write(repo, "packages/daemon/src/routes/up.ts", "export function up() {\n  return 1;\n}\n");
    write(repo, "docs/notes.md", "notes\n");
    commit(repo, "base");
    git(repo, "branch", "-f", "main");
    write(repo, "docs/notes.md", "notes, edited\n");
    commit(repo, "a docs-only change");
    const docsOnly = fakePorts();
    assert.equal((await run(repo, receipts, 2, docsOnly, { list: true })).exitCode, EXIT.pass);
    assert.ok(!docsOnly.lines.includes("  test/census-exec-calls.test.ts"), "no source changed, so no tree walker is reached");
    assert.ok(!docsOnly.lines.includes("  test/own-walk.test.ts"), docsOnly.lines.join("\n"));
    git(repo, "branch", "-f", "main");
    write(repo, "packages/daemon/src/routes/up.ts", 'import { spawn } from "node:child_process";\nexport function up() {\n  spawn("tmux", ["-V"]);\n  return 1;\n}\n');
    commit(repo, "a new tmux exec in routes/up.ts");
    const ports = fakePorts();
    assert.equal((await run(repo, receipts, 2, ports, { list: true })).exitCode, EXIT.pass);
    assert.ok(ports.lines.includes("  test/census-exec-calls.test.ts"), ports.lines.join("\n"));
    assert.ok(ports.lines.includes("  test/own-walk.test.ts"), ports.lines.join("\n"));
    assert.ok(!ports.lines.includes("  test/reads-one.test.ts"), "reading one source file is not walking the tree");
    assert.match(ports.lines.join("\n"), /trees 2[;,)]/);
  });
});

test("walksSourceTree: a recursive listing plus a source root, in each form the tree's scanners write it", () => {
  const walk = "for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) walk(e);\n";
  for (const root of [
    'const SRC = new URL("../src/", import.meta.url).pathname;',
    'const SRC = join(import.meta.dirname, "..", "src");',
    'for (const root of ["packages/daemon/src", "packages/cli/src"]) {}',
    'const DOMAIN = "src/domain";',
    'const src = path.join(packages, pkg.name, "src");',
  ]) assert.equal(walksSourceTree(walk + root), true, root);
  assert.equal(walksSourceTree('const files = readdirSync(srcDir, { recursive: true });\nconst srcDir = resolve(here, "../src");\n'), true);
  // Not a source tree: one source file, a file under src, a fixture called src.json, or a listing that does not recurse.
  assert.equal(walksSourceTree(walk + 'const f = readFileSync(join(here, "../src/startup.ts"));'), false);
  assert.equal(walksSourceTree(walk + 'const RUNNER = path.join(PACKAGE_DIR, "src", "adapters", "pi-runner.ts");'), false);
  assert.equal(walksSourceTree(walk + 'const s = path.join(root, "src.json");'), false);
  assert.equal(walksSourceTree('readdirSync(dir).map((n) => n);\nconst SRC = join(here, "..", "src");\nmkdirSync(SRC, { recursive: true });\n'), false);
});

test("a changed .test.mjs or .test.js is a test: it adds no new call names and no name stem", async () => {
  const diff = [
    "diff --git a/scripts/tool.test.mjs b/scripts/tool.test.mjs",
    "--- a/scripts/tool.test.mjs",
    "+++ b/scripts/tool.test.mjs",
    "@@ -0,0 +1 @@",
    "+  const fixture = 'await tmux.killSession(name);';",
    "diff --git a/packages/cli/lib/helper.test.js b/packages/cli/lib/helper.test.js",
    "--- a/packages/cli/lib/helper.test.js",
    "+++ b/packages/cli/lib/helper.test.js",
    "@@ -0,0 +1 @@",
    "+  api.sendShellCommand(x);",
  ].join("\n");
  assert.deepEqual(newlyCalledNames(diff), []);
  await withRepo(async ({ repo }) => {
    write(repo, "packages/daemon/test/mentions-tool.test.ts", "const watched = ['tool.test'];\n");
    write(repo, "scripts/tool.test.mjs", "export {};\n");
    commit(repo, "a script test");
    const picked = await selectReach({ repo, mergeBase: git(repo, "rev-parse", "main"), changed: ["scripts/tool.test.mjs"], packageName: "daemon", listChanged: async () => [] });
    assert.deepEqual(picked.viaNamesOnly, []);
  });
});

test("newlyCalledNames: method calls added to non-test source, counted per file, so a call moved within a file is not new", () => {
  const diff = [
    "diff --git a/packages/daemon/src/a.ts b/packages/daemon/src/a.ts",
    "--- a/packages/daemon/src/a.ts",
    "+++ b/packages/daemon/src/a.ts",
    "@@ -1,2 +1,2 @@",
    "-  await tmux.respawnPane(p);",
    "+  await tmux.respawnPane(p, cmd);",
    "+  await tmux.killSession(name);",
    "--- a removed line that starts with two dashes is content, not a header",
    "diff --git a/packages/daemon/src/b.ts b/packages/daemon/src/b.ts",
    "--- a/packages/daemon/src/b.ts",
    "+++ b/packages/daemon/src/b.ts",
    "@@ -0,0 +1 @@",
    "+  this.client.listSessions();",
    "diff --git a/packages/daemon/test/c.test.ts b/packages/daemon/test/c.test.ts",
    "--- a/packages/daemon/test/c.test.ts",
    "+++ b/packages/daemon/test/c.test.ts",
    "@@ -0,0 +1 @@",
    "+  await tmux.destroyEverything();",
    "diff --git a/packages/daemon/src/colocated.test.ts b/packages/daemon/src/colocated.test.ts",
    "--- a/packages/daemon/src/colocated.test.ts",
    "+++ b/packages/daemon/src/colocated.test.ts",
    "@@ -0,0 +1 @@",
    "+  await tmux.colocatedTestOnly();",
    "diff --git a/packages/daemon/test/helpers/h.ts b/packages/daemon/test/helpers/h.ts",
    "--- a/packages/daemon/test/helpers/h.ts",
    "+++ b/packages/daemon/test/helpers/h.ts",
    "@@ -0,0 +1 @@",
    "+  await tmux.helperOnly();",
    "diff --git a/docs/x.md b/docs/x.md",
    "--- a/docs/x.md",
    "+++ b/docs/x.md",
    "@@ -0,0 +1 @@",
    "+call `tmux.docsOnly()` here",
  ].join("\n");
  assert.deepEqual(newlyCalledNames(diff), ["killSession", "listSessions"]);
  // Inside a hunk, "--- " and "+++ " start content lines: a call removed on a line whose content begins "-- " still cancels.
  const moved = [
    "diff --git a/packages/daemon/src/q.ts b/packages/daemon/src/q.ts",
    "--- a/packages/daemon/src/q.ts",
    "+++ b/packages/daemon/src/q.ts",
    "@@ -1 +1 @@",
    "--- sql`DELETE FROM t`; await store.purgeRows(id);",
    "+await store.purgeRows(id);",
  ].join("\n");
  assert.deepEqual(newlyCalledNames(moved), []);
});

test("scannedCallNames reads the call names a census test greps source for, and nothing a test merely calls", () => {
  assert.deepEqual([...scannedCallNames(KILL_SITE_CENSUS)].sort(), ["killSession", "respawnPane"]);
  assert.deepEqual([...scannedCallNames(String.raw`expect(src).not.toMatch(/\.createSession\(/);`)], ["createSession"]);
  assert.deepEqual([...scannedCallNames(`if (text.includes(".sendKeys(")) count++;`)], ["sendKeys"]);
  assert.deepEqual([...scannedCallNames("await tmux.killSession('x'); const m = { killSession: vi.fn() };")], []);
  // A test that reads source: the camelCase names it compares (===, !==, .includes, an identifier list) are scanned names.
  assert.deepEqual([...scannedCallNames(AST_CENSUS)], ["sendShellCommand"]);
  const lists = 'const SRC = join(here, "../src"); const text = readFileSync(f); if (text.includes("respawnPane")) n++; const ALLOWED = new Set(["killSession", "listPanes"]);\n';
  assert.deepEqual([...scannedCallNames(lists)].sort(), ["killSession", "listPanes", "respawnPane"]);
  // Not in a test that never reads source, and not a single lowercase word, which there is almost always generic.
  assert.deepEqual([...scannedCallNames('if (kind === "sendShellCommand") return;\n')], []);
  assert.deepEqual([...scannedCallNames('const SRC = "../src"; readFileSync(x); if (op === "slice" || op === "error") skip();\n')], []);
});

test("tier 2 runs test:repo and vitest on each reached package, with 4 workers, no --reporter, scratch homes", async () => {
  await withRepo(async ({ repo, receipts }) => {
    write(repo, "packages/daemon/src/queue-store.ts", "export const store = 2;\n");
    const head = commit(repo, "change");
    await passTiers(repo, receipts, 1, fakePorts());
    const ports = fakePorts({ imported: { daemon: ["test/queue-store.test.ts"] } });
    assert.equal((await run(repo, receipts, 2, ports)).exitCode, EXIT.pass);
    const commands = ports.calls.map((call) => [call.command, ...call.args].join(" "));
    assert.deepEqual(commands, [
      "npm run test:repo",
      "nice -n 10 npx vitest run --maxWorkers=4 test/census-by-name.test.ts test/queue-store.test.ts",
    ]);
    assert.equal(ports.calls[1]?.cwd, join(git(repo, "rev-parse", "--show-toplevel"), "packages/daemon"));
    assert.ok(!commands.some((command) => command.includes("--reporter")));
    for (const call of ports.calls) {
      const scratchHome = call.env["HOME"];
      const scratchOpenrigHome = call.env["OPENRIG_HOME"];
      assert.ok(scratchHome !== undefined && scratchOpenrigHome !== undefined, "the run gets a scratch HOME and OPENRIG_HOME");
      assert.notEqual(scratchHome, process.env["HOME"]);
      assert.match(scratchOpenrigHome, /gate-tiers-home-/);
      assert.ok(!existsSync(scratchHome), "the scratch home is removed after the run");
    }
    const receipt = existingReceipt(receipts, head, 2);
    assert.deepEqual(receipt.detail.runs?.[1]?.summary, ["Test Files  3 passed (3)", "Tests  9 passed (9)"]);
  });
});

test("tier 2 builds the TUI before running its tests, and fails when a package run fails", async () => {
  await withRepo(async ({ repo, receipts }) => {
    write(repo, "packages/tui/test/tui.test.ts", "export const changed = true;\n");
    const head = commit(repo, "tui change");
    await passTiers(repo, receipts, 1, fakePorts());
    const ports = fakePorts({ exitCodes: { "vitest run": 1 } });
    assert.equal((await run(repo, receipts, 2, ports)).exitCode, EXIT.failed);
    assert.deepEqual(
      ports.calls.map((call) => [call.command, ...call.args].join(" ")),
      ["npm run test:repo", "npm run build", "nice -n 10 npx vitest run --maxWorkers=4 test/tui.test.ts"],
    );
    assert.equal(existingReceipt(receipts, head, 2).ok, false);
  });
});

test("tier 2 fails when test:repo fails", async () => {
  await withRepo(async ({ repo, receipts }) => {
    write(repo, "README.md", "changed\n");
    const head = commit(repo, "doc");
    await passTiers(repo, receipts, 1, fakePorts());
    assert.equal((await run(repo, receipts, 2, fakePorts({ exitCodes: { "test:repo": 1 } }))).exitCode, EXIT.failed);
    assert.equal(existingReceipt(receipts, head, 2).ok, false);
  });
});

test("tier 3 runs the given command after every lower tier passed, and can record a baseline", async () => {
  await withRepo(async ({ root, repo, receipts }) => {
    write(repo, "packages/daemon/src/queue-store.ts", "export const store = 2;\n");
    const head = commit(repo, "change");
    await passTiers(repo, receipts, 2, fakePorts());
    const ports = fakePorts();
    const baselineDir = join(root, "baselines");
    const command = ["heavy-run", "npm", "test"];
    assert.equal((await run(repo, receipts, 3, ports, { command, baselineDir })).exitCode, EXIT.pass);
    assert.deepEqual(ports.calls.map((call) => [call.command, ...call.args]), [command]);
    const baseline = JSON.parse(readFileSync(join(baselineDir, `${head}.json`), "utf8"));
    assert.equal(baseline.tier, 3);
    assert.equal(baseline.ok, true);
    assert.deepEqual(baseline.detail.summary, ["Test Files  3 passed (3)", "Tests  9 passed (9)"]);
  });
});

test("tier 3 defaults to npm test and fails with it", async () => {
  await withRepo(async ({ repo, receipts }) => {
    write(repo, "packages/daemon/src/queue-store.ts", "export const store = 2;\n");
    const head = commit(repo, "change");
    await passTiers(repo, receipts, 2, fakePorts());
    const ports = fakePorts({ exitCodes: { "npm test": 1 } });
    assert.equal((await run(repo, receipts, 3, ports)).exitCode, EXIT.failed);
    assert.deepEqual(ports.calls.map((call) => [call.command, ...call.args].join(" ")), ["npm test"]);
    assert.equal(existingReceipt(receipts, head, 3).ok, false);
  });
});

test("a run that moves HEAD or dirties the tree does not pass", async () => {
  /** @type {Array<[string, (repo: string) => void]>} */
  const acts = [
    ["moves HEAD", (repo) => { write(repo, "x.txt", "x\n"); commit(repo, "during"); }],
    ["dirties the tree", (repo) => write(repo, "left-behind.log", "x\n")],
  ];
  for (const [label, act] of acts) {
    await withRepo(async ({ repo, receipts }) => {
      write(repo, "packages/daemon/src/queue-store.ts", "export const store = 2;\n");
      const head = commit(repo, "change");
      await passTiers(repo, receipts, 0, fakePorts());
      const ports = fakePorts({ onExec: () => act(repo) });
      assert.equal((await run(repo, receipts, 1, ports)).exitCode, EXIT.failed, label);
      const receipt = existingReceipt(receipts, head, 1);
      assert.equal(receipt.ok, false, label);
      assert.equal(receipt.problems.length, 1, label);
    });
  }
});

test("--list prints the tier 2 selection without a receipt, a prerequisite or a run", async () => {
  await withRepo(async ({ repo, receipts }) => {
    write(repo, "packages/daemon/src/queue-store.ts", "export const store = 2;\n");
    const head = commit(repo, "change");
    write(repo, "uncommitted.txt", "a mutant's tree is dirty\n");
    const ports = fakePorts();
    assert.equal((await run(repo, receipts, 2, ports, { list: true })).exitCode, EXIT.pass);
    assert.equal(ports.calls.length, 0);
    assert.equal(readReceipt(receipts, head, 2), null);
    assert.ok(ports.lines.includes("  test/census-by-name.test.ts"));
  });
});

test("summary lines are read from the default reporter's output, colour codes removed", () => {
  const output = "\x1b[2m Test Files \x1b[22m \x1b[1m\x1b[32m12 passed\x1b[39m (12)\n\x1b[2m      Tests \x1b[22m 80 passed | 2 skipped (82)\nnoise\n";
  assert.deepEqual(summaryLines(output), ["Test Files  12 passed (12)", "Tests  80 passed | 2 skipped (82)"]);
});

test("the command line rejects what it cannot honour", () => {
  /** @type {string[][]} */
  const argvs = [
    [],
    ["--tier", "4", "--base", "main"],
    ["--tier", "1"],
    ["--tier", "1", "--base", "main", "--list"],
    ["--tier", "2", "--base", "main", "--", "npm", "test"],
    ["--tier", "3", "--base", "main", "--"],
    ["--tier", "2", "--base", "main", "--baseline-dir", "x"],
    ["--tier", "0", "--base", "main", "--bogus"],
  ];
  for (const argv of argvs) {
    assert.throws(() => parseArguments(argv), Error, argv.join(" "));
  }
  assert.deepEqual(parseArguments(["--tier", "3", "--base", "main", "--", "heavy-run", "npm", "test"]).command, [
    "heavy-run",
    "npm",
    "test",
  ]);
});

test("the CLI exits 64 on a usage error and 2 when it refuses", async () => {
  await withRepo(({ repo, receipts }) => {
    const usage = spawnSync(process.execPath, [GATE, "--tier", "9"], { cwd: repo, encoding: "utf8" });
    assert.equal(usage.status, 64, usage.stderr);
    const refused = spawnSync(process.execPath, [GATE, "--tier", "3", "--base", "main", "--receipts", receipts], {
      cwd: repo,
      encoding: "utf8",
    });
    assert.equal(refused.status, 2, refused.stdout + refused.stderr);
    assert.match(refused.stdout, /REFUSED: tier 0 has not passed here \(no receipt\)\./);
  });
});
