import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hermeticGitEnv, scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";
import { scanInternalLeaks } from "./internal-leak-scanner.mjs";
import { authoringApplyMode, stagePublicSkills } from "./mirror-skills.mjs";
import { withShippedKernelAddresses } from "./shipped-kernel-addresses.mjs";

/** @import { LeakRules } from "./internal-leak-scanner.mjs" */

scrubInheritedGitEnv();

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const RULES_PATH = join(REPO, "scripts/internal-tokens.generated.json");
const SPEC_DIR = "packages/daemon/specs/rigs/launch/kernel";
const INBOX_SOURCE = "packages/daemon/src/domain/gateway/destination-resolver.ts";

/** @returns {LeakRules} */
const listedRules = () => JSON.parse(readFileSync(RULES_PATH, "utf8"));

/**
 * @param {string} text
 * @param {LeakRules} rules
 */
const tokensIn = (text, rules) => scanInternalLeaks({
  path: "docs/reference/example.md", bytes: Buffer.from(text), rules,
}).map(({ token }) => token);

test("the shipped addresses are the seats of the kernel spec and the human inbox", () => {
  const rules = withShippedKernelAddresses(listedRules(), REPO);
  assert.deepEqual(rules.shipped_addresses, [
    "advisor-lead@kernel", "human@kernel", "operator-agent@kernel", "operator-human@kernel", "queue-worker@kernel",
  ]);
});

test("a doc may name a shipped kernel address", () => {
  const rules = withShippedKernelAddresses(listedRules(), REPO);
  for (const text of [
    "One queue item to `human@kernel` per answer.", "human@kernel", "Sent to human@kernel.", "(human@kernel)",
    "human@kernel, operator-human@kernel and queue-worker@kernel", "to: advisor-lead@kernel\r",
    "**human@kernel**", "human@kernel's queue", "human@kernel human@kernel", "| human@kernel |",
  ]) assert.deepEqual(tokensIn(text, rules), [], text);
  const doc = readFileSync(join(REPO, "docs/reference/question-policy.md"), "utf8");
  assert.match(doc, /human@kernel/, "positive control: the doc names the inbox");
  assert.deepEqual(tokensIn(doc, rules), []);
});

test("any other kernel address is refused", () => {
  const rules = withShippedKernelAddresses(listedRules(), REPO);
  for (const text of [
    "human-alex@kernel", "human-<person>@kernel", "alex@kernel", "@kernel", "ask @kernel", "daemon@kernel",
    // A shipped address that is only part of a longer one.
    "xhuman@kernel", "my-human@kernel", "a.human@kernel", "a_human@kernel", "a+human@kernel", "a/human@kernel", "\u00e9human@kernel",
    "human@kernel2", "human@kernel-old", "human@kernel_old", "human@kernel.example", "human@kernel/host", "human@kernel\u00e9",
    // Only the exact spelling is the address.
    "HUMAN@KERNEL", "Human@kernel", "operator.agent@kernel",
    // One shipped address does not clear the rest of its line.
    "human@kernel and human-alex@kernel", "human-alex@kernel, human@kernel",
  ]) assert.deepEqual(tokensIn(text, rules), ["@kernel"], text);
});

test("every listed term is still refused, next to a shipped address too", () => {
  const rules = withShippedKernelAddresses(listedRules(), REPO);
  const terms = [rules.path_prefixes, rules.seat_and_rig_patterns, rules.host_patterns, rules.charged_terms].flatMap((list) => list ?? []);
  assert.ok(terms.includes("@kernel") && terms.length > 1, "positive control: @kernel is listed, with others");
  for (const term of terms) {
    for (const text of [term, term.toUpperCase(), "human@kernel " + term, "x" + term + "x"]) assert.ok(tokensIn(text, rules).includes(term), text);
  }
  assert.deepEqual(tokensIn("operator-agent@kernel", rules), ["operator-agent@"], "its own listed term still refuses it");
});

test("without the shipped addresses every kernel address is refused", () => {
  assert.deepEqual(tokensIn("human@kernel", listedRules()), ["@kernel"]);
  withRepo((repo) => {
    const rules = withShippedKernelAddresses({ ...listedRules(), shipped_addresses: ["human-alex@kernel"] }, repo);
    assert.deepEqual(rules.shipped_addresses, [], "a repository with no kernel spec declares none, and a rules file cannot add one");
    assert.deepEqual(tokensIn("human@kernel human-alex@kernel", rules), ["@kernel"]);
  });
});

test("a kernel spec folder with no spec in it declares nothing, not even the human inbox", () => {
  withRepo((repo) => {
    cpSync(join(REPO, INBOX_SOURCE), join(repo, INBOX_SOURCE));
    put(repo, "docs/guide.md", "Look in human@kernel.\n");
    const guard = () => spawnSync(process.execPath, [
      join(REPO, "scripts/check-internal-leak-guard.mjs"),
      "--repo", repo, "--rules", RULES_PATH, "--mode", "tree", "--tree", join(repo, "docs"),
    ], { encoding: "utf8" });
    mkdirSync(join(repo, SPEC_DIR), { recursive: true });
    for (const other of ["", "README.md", "kernel.yaml", "rig.yaml.old"]) {
      if (other !== "") put(repo, join(SPEC_DIR, other), "name: kernel\n");
      const rules = withShippedKernelAddresses(listedRules(), repo);
      assert.deepEqual(rules.shipped_addresses, [], other);
      assert.deepEqual(tokensIn("human@kernel", rules), ["@kernel"], other);
      const refused = guard();
      assert.equal(refused.status, 1, other);
      assert.match(refused.stderr, /guide\.md: line 1: @kernel/);
    }
    cpSync(join(REPO, SPEC_DIR), join(repo, SPEC_DIR), { recursive: true });
    const allowed = guard();
    assert.equal(allowed.status, 0, "positive control: with the specs back, the inbox passes: " + allowed.stderr);
  });
});

test("the addresses follow the spec, and an unreadable source stops the scan", () => {
  withRepo((repo) => {
    cpSync(join(REPO, SPEC_DIR), join(repo, SPEC_DIR), { recursive: true });
    const load = () => withShippedKernelAddresses(listedRules(), repo).shipped_addresses;
    assert.throws(load, /destination-resolver\.ts/);
    put(repo, INBOX_SOURCE, "export const OTHER = 1;\n");
    assert.throws(load, /LOCAL_HUMAN_INBOX_ADDRESS/);
    put(repo, INBOX_SOURCE, 'export const LOCAL_HUMAN_INBOX_ADDRESS = "inbox@kernel";\n');
    put(repo, join(SPEC_DIR, "rig-extra.yaml"), "name: kernel\npods:\n  - id: night\n    members:\n      - id: watch\n");
    assert.deepEqual(load(), [
      "advisor-lead@kernel", "inbox@kernel", "night-watch@kernel", "operator-agent@kernel", "operator-human@kernel", "queue-worker@kernel",
    ]);
    for (const broken of [
      "name: kernel\n", "name: kernel\npods: []\n", "pods:\n  - id: a\n    members:\n      - id: b\n",
      "name: kernel\npods:\n  - id: a\n", "name: kernel\npods:\n  - id: a\n    members:\n      - id: ''\n",
      "name: kernel\npods:\n  - id: a\n    members:\n      - id: 'b c'\n",
    ]) {
      put(repo, join(SPEC_DIR, "rig-extra.yaml"), broken);
      assert.throws(load, /rig-extra\.yaml/, broken);
    }
  });
});

test("the leak guard passes a shipped address and refuses a private one", () => {
  withRepo((tree) => {
    const guard = () => spawnSync(process.execPath, [
      join(REPO, "scripts/check-internal-leak-guard.mjs"),
      "--repo", REPO, "--rules", RULES_PATH, "--mode", "tree", "--tree", tree,
    ], { encoding: "utf8" });
    put(tree, "guide.md", "Look in `human@kernel`.\n");
    const shipped = guard();
    assert.equal(shipped.status, 0, shipped.stderr);
    put(tree, "guide.md", "Look in `human-alex@kernel`.\n");
    const refused = guard();
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /guide\.md: line 1: @kernel/);
  });
});

test("the substance gate passes a shipped address in a reviewed doc and refuses a private one", () => {
  withRepo((repo) => {
    cpSync(join(REPO, SPEC_DIR), join(repo, SPEC_DIR), { recursive: true });
    cpSync(join(REPO, INBOX_SOURCE), join(repo, INBOX_SOURCE));
    put(repo, "package.json", JSON.stringify({ name: "kernel-address-fixture", version: "1.0.0", files: ["public", "surfaces.json"] }));
    put(repo, "surfaces.json", JSON.stringify({ schemaVersion: 1, roots: ["public"] }));
    /** @param {string[]} args */
    const git = (...args) => execFileSync("git", args, { cwd: repo, env: hermeticGitEnv(), encoding: "utf8" }).trim();
    git("init");
    /** @param {string} text */
    const gate = (text) => {
      put(repo, "public/guide.md", text);
      git("add", "-A");
      git("-c", "user.name=QA", "-c", "user.email=qa@example.invalid", "commit", "-m", "fixture");
      return withFolder((out) => {
        put(out, "review.json", JSON.stringify({ surfaces: [{
          path: "public/guide.md", sha256: createHash("sha256").update(text).digest("hex"), verdict: "ship",
          reason: "Generic product guidance.", candidateDispositions: [],
        }] }));
        const result = spawnSync(process.execPath, [
          join(REPO, "scripts/check-substance-gate.mjs"), "--repo", repo, "--package-root", repo, "--rules", RULES_PATH,
          "--surface-manifest", join(repo, "surfaces.json"), "--review", join(out, "review.json"),
          "--receipt", join(out, "receipt.json"), "--judge", "qa@fixture", "--cut-sha", git("rev-parse", "HEAD"),
        ], { encoding: "utf8" });
        return { ...result, receipt: result.status === 0 ? JSON.parse(readFileSync(join(out, "receipt.json"), "utf8")) : undefined };
      });
    };
    const shipped = gate("Look in human@kernel.\n");
    assert.equal(shipped.status, 0, shipped.stderr);
    assert.equal(shipped.receipt.activeRulesByClass.content.shipped_addresses, 5, "the receipt records the exception");
    const refused = gate("Look in human-alex@kernel.\n");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /position-knowledge: public\/guide\.md: line 1: @kernel/);
  });
});

test("the skill mirror reads the shipped addresses, and keeps only those in frontmatter", async () => {
  const saved = { cwd: process.cwd(), canon: process.env["OPENRIG_SKILL_CANON_ROOT"] };
  /** @type {LeakRules[]} */
  const seen = [];
  try {
    process.chdir(REPO);
    process.env["OPENRIG_SKILL_CANON_ROOT"] = REPO;
    await authoringApplyMode({
      generateControlPlaneJson: () => undefined,
      regeneratePublicSkills: async ({ rules }) => {
        seen.push(rules);
        return { changes: [] };
      },
    });
  } finally {
    process.chdir(saved.cwd);
    if (saved.canon === undefined) delete process.env["OPENRIG_SKILL_CANON_ROOT"];
    else process.env["OPENRIG_SKILL_CANON_ROOT"] = saved.canon;
  }
  const rules = seen[0];
  assert.ok(rules);
  assert.deepEqual(rules, withShippedKernelAddresses(listedRules(), REPO));
  withRepo((root) => {
    put(root, "canon/alpha/SKILL.md", "---\nname: alpha\ninbox: human@kernel\nowner: human-alex@kernel\n---\nAsk human@kernel.\n");
    stagePublicSkills({ canonRoot: join(root, "canon"), stagingRoot: join(root, "out"), membership: { product_public: { clean: ["alpha"] } }, rules });
    assert.equal(readFileSync(join(root, "out/alpha/SKILL.md"), "utf8"), "---\nname: alpha\ninbox: human@kernel\n---\nAsk human@kernel.\n");
  });
});

/** @param {(repo: string) => void} run */
function withRepo(run) {
  withFolder(run);
}

/**
 * @template T
 * @param {(folder: string) => T} run
 * @returns {T}
 */
function withFolder(run) {
  const folder = mkdtempSync(join(tmpdir(), "openrig-kernel-addresses-"));
  try {
    return run(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * @param {string} root
 * @param {string} path
 * @param {string} content
 */
function put(root, path, content) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}
