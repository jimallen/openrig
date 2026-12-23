import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


const COMPACTION_TEMPLATE = "   `<launch cwd>/.openrig/compaction/preparation/<session>/<attempt>/RESTORE-MAP.md`; its parent";

test("scanner blocks internal paths before reading content", async () => {
  const scanner = await loadScanner();
  const findings = scanner.scanInternalLeaks({
    path: "skills/openrig-user/internal/host.md",
    bytes: Buffer.from("clean text\n"),
    rules: fixtureRules(),
  });

  assert.deepEqual(findings, [
    {
      file: "skills/openrig-user/internal/host.md",
      token: "**/internal/**",
      line: 1,
      remedy: scanner.INTERNAL_LEAK_REMEDY,
      kind: "path",
    },
  ]);
});

test("scanner reports case-insensitive text tokens with file, token, line, and remedy", async () => {
  const scanner = await loadScanner();
  const findings = scanner.scanInternalLeaks({
    path: "skills/public/SKILL.md",
    bytes: Buffer.from("# Public\nContact OPERATOR-AGENT@kernel.\n"),
    rules: fixtureRules(),
  });

  assert.equal(findings.length, 1);
  assert.deepEqual(findings[0], {
    file: "skills/public/SKILL.md",
    token: "operator-agent@",
    line: 2,
    remedy: scanner.INTERNAL_LEAK_REMEDY,
    kind: "content",
  });
  assert.match(scanner.buildInternalLeakMessage(findings), /skills\/public\/SKILL\.md/);
  assert.match(scanner.buildInternalLeakMessage(findings), /operator-agent@/);
  assert.match(scanner.buildInternalLeakMessage(findings), /line 2/i);
  assert.match(scanner.buildInternalLeakMessage(findings), /sidecar|fence|genericize|host-only/i);
});

test("scanner honors an allowed-context substring on the same line only", async () => {
  const scanner = await loadScanner();
  const findings = scanner.scanInternalLeaks({
    path: "skills/public/SKILL.md",
    bytes: Buffer.from(
      [
        "Do not ship operator-agent@ examples.",
        "A later operator-agent@ reference is still a leak.",
        "",
      ].join("\n"),
    ),
    rules: fixtureRules(),
  });

  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.line, 2);
});

test("scanner finds tokens in NUL-containing bytes and does not crash on clean binary bytes", async () => {
  const scanner = await loadScanner();
  const planted = scanner.scanInternalLeaks({
    path: "skills/public/fixture.bin",
    bytes: Buffer.concat([
      Buffer.from([0, 1, 2]),
      Buffer.from("mm2-secret"),
      Buffer.from([0, 255]),
    ]),
    rules: fixtureRules(),
  });
  assert.ok(planted.some((finding) => finding.token === "mm2-"));

  assert.doesNotThrow(() =>
    scanner.scanInternalLeaks({
      path: "skills/public/clean.bin",
      bytes: Buffer.from([0, 1, 2, 3, 255]),
      rules: fixtureRules(),
    }),
  );
});

test("exact-line allowances preserve modified lines, adjacent findings and internal paths", async () => {
  const { scanInternalLeaks } = await loadScanner();
  const line = COMPACTION_TEMPLATE;
  const rules = {
    ...fixtureRules(),
    path_prefixes: [".openrig/compaction/"],
    allowed_context_lines: [line],
  };
  /**
   * @param {string} text
   * @param {string} [path]
   */
  const scan = (text, path = "skills/public/SKILL.md") => scanInternalLeaks({
    path, bytes: Buffer.from(text), rules,
  });

  assert.deepEqual(scan(line), []);
  for (const modified of [
    line.replace("<launch cwd>", "/home/example/project"),
    line.replace("<session>/<attempt>", "session-1/attempt-1"),
    `${line} appended detail`,
    `prefix ${line}`,
    line.trimStart(),
    line.toUpperCase(),
  ]) {
    assert.ok(scan(modified).some(({ token }) => token === ".openrig/compaction/"));
  }
  assert.deepEqual(scan(`${line}\n.openrig/compaction/private.txt\n`).map(({ line }) => line), [2]);
  assert.equal(scan(line, "skills/internal/SKILL.md")[0]?.kind, "path");
});

test("generated rules allow the shipped compaction template and still detect concrete paths", async () => {
  const { scanInternalLeaks } = await loadScanner();
  const rules = JSON.parse(readFileSync(new URL("./internal-tokens.generated.json", import.meta.url), "utf8"));
  const bytes = readFileSync(new URL(
    "../packages/daemon/assets/plugins/openrig-core/skills/claude-compaction-restore/SKILL.md",
    import.meta.url,
  ));
  assert.ok(bytes.toString("utf8").split("\n").includes(COMPACTION_TEMPLATE));
  assert.ok(rules.allowed_context_lines.includes(COMPACTION_TEMPLATE));
  assert.ok(rules.path_prefixes.includes(".openrig/compaction/"));
  for (const path of [
    "daemon/assets/plugins/openrig-core/skills/claude-compaction-restore/SKILL.md",
    "daemon/context-packs/skills/claude-compaction-restore/SKILL.md",
  ]) {
    assert.deepEqual(scanInternalLeaks({ path, bytes, rules }), []);
    const changed = Buffer.from(bytes.toString("utf8").replace(COMPACTION_TEMPLATE,
      `${COMPACTION_TEMPLATE} .openrig/compaction/preparation/session-1/attempt-1/RESTORE-MAP.md`));
    assert.ok(scanInternalLeaks({ path, bytes: changed, rules }).some(({ token }) =>
      token === ".openrig/compaction/"));
  }
});

test("a charged term split across two words of a camel-case name is not a leak (workspaces-qpp2r)", async () => {
  const { scanInternalLeaks } = await loadScanner();
  for (const name of [
    "FileNotFoundError", "ModuleNotFoundError", "RigNotFoundError", "PackageNotFoundError",
    "HTTPNotFoundError", "NotFoundErsatz", "notFoundErr", "foundError", "rig_NotFoundError",
  ]) {
    assert.deepEqual(scanInternalLeaks({
      path: "skills/public/run.py", bytes: Buffer.from("except " + name + ":\n"), rules: fixtureRules(),
    }), [], name);
  }
});

test("a charged term is still a leak in any case and inside longer names (workspaces-qpp2r)", async () => {
  const { scanInternalLeaks } = await loadScanner();
  for (const text of [
    "founder", "Founder", "FOUNDER", "FoundEr", "foundER", "fOuNdEr",
    "founders", "Founders", "FoundErs", "FOUNDERS", "founder's", "FoundEr's",
    "co-founder", "cofounder", "coFounder", "CoFounders",
    "founderRegistry", "FounderQueueViewItem", "parkOnFounder", "FoundErQueue", "UFOUNDER", "U0FOUNDER",
    "founder_id", "the_FoundEr_id", "FoundEr2", "2founder", "founder.md", "(founder)",
    // An escape in source text puts a letter in front of the word.
    String.raw`"\nfounder"`,
    // No change of case shows where the words part, so these stay findings.
    "filenotfounderror", "FILENOTFOUNDERROR",
    // One allowed name does not clear the rest of its line.
    "FileNotFoundError: ask the founder", "founder: FileNotFoundError", "FileNotFoundErrorFounder",
    // Lowercasing this letter makes the line longer, so positions no longer line up.
    "\u0130 FileNotFoundError founder", "\u0130 founderRegistry",
  ]) {
    assert.deepEqual(scanInternalLeaks({
      path: "skills/public/SKILL.md", bytes: Buffer.from(text + "\n"), rules: fixtureRules(),
    }).map(({ token }) => token), ["founder"], text);
  }
});

test("every generated term is still found in any case, and path, seat and host names keep the plain match (workspaces-qpp2r)", async () => {
  const { scanInternalLeaks } = await loadScanner();
  const rules = JSON.parse(readFileSync(new URL("./internal-tokens.generated.json", import.meta.url), "utf8"));
  /** @param {string} text */
  const tokensIn = (text) => scanInternalLeaks({
    path: "skills/public/SKILL.md", bytes: Buffer.from(text), rules,
  }).map(({ token }) => token);
  /** @type {string[]} */
  const names = [...rules.path_prefixes, ...rules.seat_and_rig_patterns, ...rules.host_patterns];
  assert.ok(names.length > 0 && rules.charged_terms.length > 0, "positive control: there are terms to check");
  for (const term of [...names, ...rules.charged_terms]) {
    for (const text of [term, term.toUpperCase(), term.toLowerCase(), "see " + term + " here"]) {
      assert.ok(tokensIn(text).includes(term), text);
    }
  }
  for (const term of names) assert.ok(tokensIn("x" + term + "x").includes(term), term);
  assert.deepEqual(tokensIn("LinkPixel"), ["linkpix"]);
});

test("the shipped scripts that catch NotFoundError pass the generated rules (workspaces-qpp2r)", async () => {
  const { scanInternalLeaks } = await loadScanner();
  const rules = JSON.parse(readFileSync(new URL("./internal-tokens.generated.json", import.meta.url), "utf8"));
  const skills = "../packages/daemon/assets/plugins/openrig-core/skills/";
  for (const script of ["openrig-operating-model/scripts/compose.py", "refocusing/scripts/trace-to-root.py"]) {
    const text = readFileSync(new URL(skills + script, import.meta.url), "utf8");
    assert.match(text, /NotFoundError/, "positive control: the script still has the name");
    assert.deepEqual(scanInternalLeaks({ path: script, bytes: Buffer.from(text), rules }), []);
    const planted = Buffer.from(text + "# ask the founder\n");
    assert.deepEqual(scanInternalLeaks({ path: script, bytes: planted, rules }).map(({ token }) => token), ["founder"]);
  }
});

test("scanner returns findings in deterministic path/token/line order", async () => {
  const scanner = await loadScanner();
  const findings = scanner.scanInternalLeaks({
    path: "skills/public/SKILL.md",
    bytes: Buffer.from("founder\noperator-agent@kernel\nfounder\n"),
    rules: fixtureRules(),
  });

  assert.deepEqual(
    findings.map(({ token, line }) => ({ token, line })),
    [
      { token: "founder", line: 1 },
      { token: "operator-agent@", line: 2 },
      { token: "founder", line: 3 },
    ],
  );
});

/** @returns {Promise<typeof import("./internal-leak-scanner.mjs")>} */
async function loadScanner() {
  const moduleUrl = new URL("./internal-leak-scanner.mjs", import.meta.url);
  const scanner = await import(moduleUrl.href).catch(() => null);
  assert.ok(scanner, "scripts/internal-leak-scanner.mjs must exist");
  assert.equal(typeof scanner.scanInternalLeaks, "function");
  assert.equal(typeof scanner.buildInternalLeakMessage, "function");
  return scanner;
}

function fixtureRules() {
  return {
    path_prefixes: ["openrig-work/"],
    seat_and_rig_patterns: ["operator-agent@"],
    host_patterns: ["mm2-"],
    charged_terms: ["founder"],
    internal_path_globs: ["*.internal.*", "**/internal/**", "*-internal/**"],
    allowed_context_substrings: ["do not ship"],
  };
}
