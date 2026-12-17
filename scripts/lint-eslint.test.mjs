import { hermeticGitEnv, scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";
// workspaces-wwb: the repo's ESLint setup. The full run is what `npm run lint` does (scripts/lint-eslint.mjs); these
// rows pin the parts where the linter could silently stop biting: a rule turned off in the config, inline directives
// taking effect again, a file left out of every group, a stale, ignored or raised debt record, a killed run read as a pass.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { ESLint } from "eslint";
import tseslint from "typescript-eslint";
import config, { DOT_NOTATION_FILES, DOT_NOTATION_TEST_FILES, NO_CONFUSING_VOID_EXPRESSION_FILES, NO_EMPTY_FUNCTION_FILES, NO_MEANINGLESS_VOID_OPERATOR_FILES, NO_NON_NULL_ASSERTION_FILES, NO_UNNECESSARY_BOOLEAN_LITERAL_COMPARE_FILES, NO_UNNECESSARY_CONDITION_FILES, NO_UNNECESSARY_TEMPLATE_EXPRESSION_FILES, NO_UNNECESSARY_TYPE_ARGUMENTS_FILES, NO_UNNECESSARY_TYPE_CONVERSION_FILES, PREFER_NULLISH_COALESCING_FILES, TYPED_FILES, UNIFIED_SIGNATURES_FILES } from "../eslint.config.mjs";
import {
  BASE_ENV, DAEMON_TEST_SHARDS_ENV, DAEMON_TEST_SHARD_MIN_FILES, DEFAULT_DAEMON_TEST_SHARDS, DEFAULT_MEMORY_GB, GROUPS, MEMORY_ENV,
  REST_PEAK_GB, SUPPRESSIONS_FILE, WIDE_CAP_DAEMON_TEST_SHARDS, baseRef, cacheKey, checkRecord, daemonTestShardsCount, eslintExtraArgs,
  exitOf, extraInputs, groupRuns, integrationBranch, lintableFiles, memoryCapGb, nextToStart, prepareCache, recordRaises, renamedSince,
  ruleTotals, runPlan, runWithinCap, shardFiles, staleEntries,
} from "./lint-eslint.mjs";

scrubInheritedGitEnv();

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OFF = new Set(["off", 0]);
// Assembled from parts, as in gate-tiers.mjs, so this file's own lines never read as a suppression.
const DISABLE_NEXT_LINE = ["eslint", "disable", "next", "line"].join("-");
const severity = (value) => (Array.isArray(value) ? value[0] : value);

test("no config block turns a rule off, except typescript-eslint's own swap of core rules it covers", () => {
  // A preset block keeps its shipped name; one pulled in through `extends` is named "<our block> > <preset block>".
  const shipped = Object.values(tseslint.configs).flatMap((c) => (Array.isArray(c) ? c : [c]));
  const typeCheckerCovers = tseslint.configs.eslintRecommended;
  let swaps = 0;
  for (const block of config) {
    const rules = block.rules ?? {};
    const off = Object.keys(rules).filter((rule) => OFF.has(severity(rules[rule])));
    if (off.length === 0) continue;
    const presetName = block.name?.split(" > ").at(-1);
    assert.ok(
      shipped.some((s) => s.name === presetName && isDeepStrictEqual(s.rules, rules)),
      `${block.name ?? "an unnamed block"} turns ${off.join(", ")} off and is not a block typescript-eslint ships`,
    );
    for (const rule of off) {
      swaps += 1;
      assert.ok(!rule.includes("/"), `${rule}: only a core rule may be swapped out`);
      // typescript-eslint's own metadata names the core rule each of its rules replaces (true: the same name).
      const replacedBy = Object.entries(rules).filter(([name, value]) => {
        const extendsBase = tseslint.plugin.rules[name.replace(/^@typescript-eslint\//, "")]?.meta?.docs?.extendsBaseRule;
        const base = extendsBase === true ? name.replace(/^@typescript-eslint\//, "") : extendsBase;
        return name.startsWith("@typescript-eslint/") && base === rule && !OFF.has(severity(value));
      });
      const covered = presetName === typeCheckerCovers.name || replacedBy.length > 0;
      assert.ok(covered, `${rule} is off in ${block.name} with neither its replacement on nor the type checker covering it`);
    }
  }
  assert.ok(swaps > 0, "control: the preset's swap blocks are present and were inspected");
  for (const block of config.filter((b) => b.name?.startsWith("openrig/") && !b.name.includes(" > "))) {
    for (const [rule, value] of Object.entries(block.rules ?? {})) {
      assert.equal(severity(value), "error", `${block.name} must enable ${rule} at error severity`);
    }
  }
});

test("pattern rules run on typed TypeScript and stay off JavaScript", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const typed = await eslint.calculateConfigForFile(join(ROOT, "packages/daemon/src/server.ts"));
  const javascript = await eslint.calculateConfigForFile(join(ROOT, "scripts/lint-eslint.mjs"));
  for (const rule of ["prefer-regexp-exec", "prefer-includes", "prefer-string-starts-ends-with", "prefer-find", "prefer-for-of"]) {
    const name = `@typescript-eslint/${rule}`;
    assert.equal(severity(typed.rules[name]), 2, `${name} must be an error in typed TypeScript`);
    assert.ok(javascript.rules[name] === undefined || OFF.has(severity(javascript.rules[name])), `${name} must not be added to JavaScript`);
  }
});

// workspaces-39r49 (L458, oi4t.8): prefer-for-of must cover every package's TypeScript sources and tests, not only daemon/src/server.ts.
test("prefer-for-of runs across all workspace packages and TypeScript extensions, never narrowed to one package", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const tsSamples = [
    "packages/daemon/src/server.ts",
    "packages/daemon/test/example.test.ts",
    "packages/cli/src/index.ts",
    "packages/ui/src/App.tsx",
    "packages/tui/src/index.ts",
    "scripts/example.mts",
  ];
  for (const rel of tsSamples) {
    const resolved = await eslint.calculateConfigForFile(join(ROOT, rel));
    assert.equal(severity(resolved.rules["@typescript-eslint/prefer-for-of"]), 2, `@typescript-eslint/prefer-for-of must be an error on ${rel}`);
  }
});

test("inline directives have no effect: noInlineConfig is on and a disable comment does not silence", async () => {
  assert.ok(config.some((b) => b.linterOptions?.noInlineConfig === true));
  const eslint = new ESLint({ cwd: ROOT });
  const filePath = join(ROOT, "scripts", "__wwb-inline-directive.mjs");
  const [silenced] = await eslint.lintText(`// ${DISABLE_NEXT_LINE} no-unused-vars\nconst unused = 1;\n`, { filePath });
  const [plain] = await eslint.lintText("const unused = 1;\n", { filePath });
  const rules = (r) => r.messages.map((m) => m.ruleId).filter(Boolean);
  assert.deepEqual(rules(plain), ["@typescript-eslint/no-unused-vars"], "control: the finding exists without a directive");
  assert.deepEqual(rules(silenced), rules(plain));
  assert.ok(silenced.messages.some((m) => m.ruleId === null && /noInlineConfig/.test(m.message)));
});

test("type-aware rules run on package sources (a floating promise in packages/tui/src is found)", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const filePath = join(ROOT, "packages", "tui", "src", "index.ts");
  const original = readFileSync(filePath, "utf8");
  const floating = async (code) =>
    (await eslint.lintText(code, { filePath }))[0].messages.filter((m) => m.ruleId === "@typescript-eslint/no-floating-promises").length;
  const before = await floating(original);
  assert.equal(await floating(`${original}\nexport async function wwbProbe(): Promise<void> {}\nwwbProbe();\n`), before + 1);
});

test("oi4t.23.3: eight zero-finding strict typed rules are enabled at error on TS, off on JS, and each detects its forbidden construct", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const typed = await eslint.calculateConfigForFile(join(ROOT, "packages/daemon/src/server.ts"));
  const javascript = await eslint.calculateConfigForFile(join(ROOT, "scripts/lint-eslint.mjs"));
  const filePath = join(ROOT, "packages", "tui", "src", "index.ts");
  const original = readFileSync(filePath, "utf8");
  const cases = [
    ["no-generated-empty-object-type", 'export type Oi4tEmpty = Omit<{ a: number }, "a">;\n'],
    ["no-mixed-enums", 'export enum Oi4tMixed { A = 0, B = "b" }\n'],
    ["no-non-null-asserted-nullish-coalescing", 'const oi4tMaybe: string | undefined = undefined;\nexport const oi4tCoalesce: string = oi4tMaybe! ?? "fallback";\n'],
    ["no-unsafe-enum-assignment", "enum Oi4tNum { A = 0 }\nexport const oi4tUnsafe: Oi4tNum = 1;\n"],
    ["no-useless-constructor", "export class Oi4tCtor { constructor() {} }\n"],
    ["prefer-literal-enum-member", "const oi4tVal = 1;\nexport enum Oi4tNonLit { A = oi4tVal }\n"],
    ["prefer-return-this-type", "export class Oi4tChain { next(): Oi4tChain { return this; } }\n"],
    ["related-getter-setter-pairs", "export interface Oi4tPair { get value(): string; set value(v: number); }\n"],
  ];
  for (const [rule, snippet] of cases) {
    const name = `@typescript-eslint/${rule}`;
    assert.equal(severity(typed.rules[name]), 2, `${name} must be enabled at error on typed TypeScript`);
    assert.ok(javascript.rules[name] === undefined || OFF.has(severity(javascript.rules[name])), `${name} must stay off JavaScript`);
    const [result] = await eslint.lintText(`${original}\n${snippet}`, { filePath });
    assert.ok(
      result.messages.some((m) => m.ruleId === name),
      `${name} control must fire on its forbidden construct (got: ${result.messages.map((m) => m.ruleId).join(", ")})`,
    );
  }
});

test("oi4t.23.60: no-confusing-void-expression is enabled at error on its positive cohort, off on JS, and fires on a void arrow", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const ruleName = "@typescript-eslint/no-confusing-void-expression";
  const javascript = await eslint.calculateConfigForFile(join(ROOT, "scripts/lint-eslint.mjs"));
  assert.ok(javascript.rules[ruleName] === undefined || OFF.has(severity(javascript.rules[ruleName])), `${ruleName} must stay off JavaScript`);
  assert.ok(NO_CONFUSING_VOID_EXPRESSION_FILES.length >= 1209);
  const slice_workspaces_oi4t_23_68_files = [
    "packages/cli/test/config-store-extended.test.ts",
    "packages/cli/test/b67f-connection-auth.test.ts",
    "packages/cli/test/agent-image.test.ts",
    "packages/cli/test/send-recheck-unreadable.test.ts",
    "packages/cli/test/config-atomic-write.test.ts",
    "packages/cli/test/destroy-hc.test.ts",
    "packages/cli/test/worktree-gc.test.ts",
    "packages/cli/test/provider.test.ts",
    "packages/cli/test/context.test.ts",
    "packages/cli/test/launch-status-cli-sites-parity.test.ts",
    "packages/cli/test/atomic-text-write.test.ts",
    "packages/cli/test/bundle-check.test.ts",
    "packages/cli/test/client-endpoint.test.ts",
    "packages/cli/test/host-registry-http.test.ts",
    "packages/cli/test/s4jl-destroy-ownership.test.ts",
    "packages/cli/src/commands/auth.ts",
    "packages/cli/test/b67f-review-fix.test.ts",
    "packages/cli/test/config-daemon-values-parity.test.ts",
    "packages/cli/test/hc-health.test.ts",
    "packages/cli/test/http-fetch.test.ts",
    "packages/cli/test/lwx3-peer-refusal.test.ts",
    "packages/cli/test/ob79-12-healthz-redirect.test.ts",
    "packages/cli/test/vgjv-stalled-daemon-diagnosis.test.ts",
    "packages/cli/test/xow7-operator-owner.test.ts",
    "packages/cli/test/daemon-lifecycle.test.ts",
    "packages/cli/test/down-folder.test.ts",
    "packages/cli/test/edg-file-store.test.ts",
    "packages/cli/test/package-working-directory.test.ts",
    "packages/cli/src/commands/daemon.ts",
    "packages/cli/src/commands/host.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_68_files) {
    assert.ok(NO_CONFUSING_VOID_EXPRESSION_FILES.includes(relPath), `workspaces-oi4t.23.68 file missing from NO_CONFUSING_VOID_EXPRESSION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_175_files = [
    "packages/cli/test/0xcq-doctor-owner-check.test.ts",
    "packages/cli/test/98yn-loopback-client.test.ts",
    "packages/cli/test/clkz-refusal-output.test.ts",
    "packages/cli/test/context-install-suffixes.test.ts",
    "packages/cli/test/daemon-lifecycle-event-loop.test.ts",
    "packages/cli/test/gateway-human-lifecycle-verb.test.ts",
    "packages/cli/test/graph-command.test.ts",
    "packages/cli/test/host-add-by-url.test.ts",
    "packages/cli/test/ob79-8-json-redirect-refusal.test.ts",
    "packages/cli/test/proof.test.ts",
    "packages/cli/src/commands/setup.ts",
    "packages/cli/src/daemon-child-supervisor.ts",
    "packages/cli/src/commands/crash-cart.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_175_files) {
    assert.ok(NO_CONFUSING_VOID_EXPRESSION_FILES.includes(relPath), `workspaces-oi4t.23.175 file missing from NO_CONFUSING_VOID_EXPRESSION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_69_files = [
    "packages/cli/src/daemon-lifecycle.ts",
    "packages/cli/src/hc-core-probe.ts",
    "packages/cli/src/http-fetch.ts",
    "packages/cli/test/fetch-guard.test.ts",
    "packages/cli/test/kernel-ready-deadline.test.ts",
    "packages/cli/test/ob79-7-human-refusal.test.ts",
    "packages/cli/test/provider-usage-windows.test.ts",
    "packages/cli/test/up.test.ts",
    "packages/cli/test/usage.test.ts",
    "packages/cli/test/worktree-gc-self.test.ts",
    "packages/cli/src/commands/db.ts",
    "packages/cli/src/commands/destroy.ts",
    "packages/cli/src/commands/project-jev.ts",
    "packages/cli/src/commands/slack.ts",
    "packages/cli/src/tmux-health.ts",
    "packages/cli/test/08q9-long-budget-redirects.test.ts",
    "packages/cli/test/095g-healthz-redirect.test.ts",
    "packages/cli/test/b67f-nonloopback-stub.test.ts",
    "packages/cli/test/browser-boundary-cli-render.test.ts",
    "packages/cli/test/bundle-configuration.test.ts",
    "packages/cli/test/bundle-source.test.ts",
    "packages/cli/test/clkz-redirect-withheld.test.ts",
    "packages/cli/test/clkz-socket-reason.test.ts",
    "packages/cli/test/config-reset-failure.test.ts",
    "packages/cli/test/config.test.ts",
    "packages/cli/test/context-work-install.test.ts",
    "packages/cli/test/down-remote-outcome.test.ts",
    "packages/cli/test/env-status-http-errors.test.ts",
    "packages/cli/test/env-summary-http-errors.test.ts",
    "packages/cli/test/g2ss-client-policy.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_69_files) {
    assert.ok(NO_CONFUSING_VOID_EXPRESSION_FILES.includes(relPath), `workspaces-oi4t.23.69 file missing from NO_CONFUSING_VOID_EXPRESSION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_176_files = [
    "packages/cli/test/g2ss-health-probes.test.ts",
    "packages/cli/test/helpers/guided-refusal-daemon.ts",
    "packages/cli/test/host-bindings.test.ts",
    "packages/cli/test/import-running-name-render.test.ts",
    "packages/cli/test/live-daemon-guard.test.ts",
    "packages/cli/test/mission-composition.test.ts",
    "packages/cli/test/n2rl-destroy-live-db.test.ts",
    "packages/cli/test/ng4h-owner-retry.test.ts",
    "packages/cli/test/ob79-9-human-healthz-refusal.test.ts",
    "packages/cli/test/ob79-group-h-refusal.test.ts",
    "packages/cli/test/ps-resources.test.ts",
    "packages/cli/test/qdlz-host-doctor.test.ts",
    "packages/cli/test/refusal-hint-verbs-census.test.ts",
    "packages/cli/test/seat-credential-verified-fetch.test.ts",
    "packages/cli/test/seat.test.ts",
    "packages/cli/test/slack-cutover-cli.test.ts",
    "packages/cli/test/status.test.ts",
    "packages/cli/test/tui-timezone.test.ts",
    "packages/cli/test/workflow-follow-connect-deadline.test.ts",
    "packages/cli/test/worktree-sweep-adapters.test.ts",
    "packages/cli/src/client.ts",
    "packages/cli/src/commands/chatroom.ts",
    "packages/cli/src/commands/context.ts",
    "packages/cli/src/commands/doctor.ts",
    "packages/cli/src/commands/export.ts",
    "packages/cli/src/commands/queue.ts",
    "packages/cli/src/commands/roster.ts",
    "packages/cli/src/commands/workflow-follow.ts",
    "packages/cli/src/cross-host-executor.ts",
    "packages/cli/src/fetch-with-timeout.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_176_files) {
    assert.ok(NO_CONFUSING_VOID_EXPRESSION_FILES.includes(relPath), `workspaces-oi4t.23.176 file missing from NO_CONFUSING_VOID_EXPRESSION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_177_files = [
    "packages/cli/src/front-door.ts",
    "packages/cli/src/lib/file-transfer.ts",
    "packages/cli/src/node-runtime-gate.ts",
    "packages/cli/src/shared-tui.ts",
    "packages/cli/src/system-preflight.ts",
    "packages/cli/src/worktree-sweep.ts",
    "packages/cli/test/absent-values.test.ts",
    "packages/cli/test/agent.test.ts",
    "packages/cli/test/b8-probe-honesty.test.ts",
    "packages/cli/test/bootstrap-http-errors.test.ts",
    "packages/cli/test/bootstrap-source-paths.test.ts",
    "packages/cli/test/bundle-behaviour.test.ts",
    "packages/cli/test/chatroom.test.ts",
    "packages/cli/test/client-body-timeout.test.ts",
    "packages/cli/test/client.test.ts",
    "packages/cli/test/codex-auth-command.test.ts",
    "packages/cli/test/codex-auth-credential.test.ts",
    "packages/cli/test/codex-auth-ops.test.ts",
    "packages/cli/test/codex-auth-saveswitch.test.ts",
    "packages/cli/test/codex-auth-seats-guarded.test.ts",
    "packages/cli/test/codex-auth-seats.test.ts",
    "packages/cli/test/compact-plan-inventory-http.test.ts",
    "packages/cli/test/config-daemon-settings-parity.test.ts",
    "packages/cli/test/context-address-fork.test.ts",
    "packages/cli/test/context-auto-start.test.ts",
    "packages/cli/test/context-local-install-failure.test.ts",
    "packages/cli/test/daemon-listening.test.ts",
    "packages/cli/test/destroy-enumeration-failure.test.ts",
    "packages/cli/test/destroy.test.ts",
    "packages/cli/test/export-import.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_177_files) {
    assert.ok(NO_CONFUSING_VOID_EXPRESSION_FILES.includes(relPath), `workspaces-oi4t.23.177 file missing from NO_CONFUSING_VOID_EXPRESSION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_178_files = [
    "packages/cli/test/fetch-with-timeout.test.ts",
    "packages/cli/test/harnesstax-declared-configurations.test.ts",
    "packages/cli/test/home-token-chokepoint-census.test.ts",
    "packages/cli/test/home-token-owned-start.test.ts",
    "packages/cli/test/host-doctor-daemon-health.test.ts",
    "packages/cli/test/host-registry-write.test.ts",
    "packages/cli/test/host-select.test.ts",
    "packages/cli/test/hwzc-withheld-credential-refusal.test.ts",
    "packages/cli/test/library-list-http-errors.test.ts",
    "packages/cli/test/lifecycle-db-path-census.test.ts",
    "packages/cli/test/node-runtime-gate-census.test.ts",
    "packages/cli/test/ob79-group-k-refusal.test.ts",
    "packages/cli/test/omdx-daemon-status-guided-health.test.ts",
    "packages/cli/test/package.test.ts",
    "packages/cli/test/pkrl-start-preview-refusal.test.ts",
    "packages/cli/test/plugin.test.ts",
    "packages/cli/test/qa-c6oi-repro.test.ts",
    "packages/cli/test/queue-on-receipt.test.ts",
    "packages/cli/test/queue-update-metadata-reject-cli.test.ts",
    "packages/cli/test/queue-write-receipt.test.ts",
    "packages/cli/test/restore-git-fixture-env.test.ts",
    "packages/cli/test/restore-packet-runtime-guard.test.ts",
    "packages/cli/test/rig.test.ts",
    "packages/cli/test/scope-audit-shadowed-node.test.ts",
    "packages/cli/test/scope-convention-scaffold.test.ts",
    "packages/cli/test/scope-fs.test.ts",
    "packages/cli/test/seat-auto-start-guard.test.ts",
    "packages/cli/test/send-file-process.test.ts",
    "packages/cli/test/send.test.ts",
    "packages/cli/test/slack-channel-map-cli.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_178_files) {
    assert.ok(NO_CONFUSING_VOID_EXPRESSION_FILES.includes(relPath), `workspaces-oi4t.23.178 file missing from NO_CONFUSING_VOID_EXPRESSION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_179_files = [
    "packages/cli/test/slack-verify-transport.test.ts",
    "packages/cli/test/snapshot-restore.test.ts",
    "packages/cli/test/specs.test.ts",
    "packages/cli/test/start-kernel-evidence.test.ts",
    "packages/cli/test/sweep-c-config-boot-key-notice.test.ts",
    "packages/cli/test/team-permission-parser.test.ts",
    "packages/cli/test/terminal-open-budget.test.ts",
    "packages/cli/test/transport-client-budget-census.test.ts",
    "packages/cli/test/tui-commands-dump.test.ts",
    "packages/cli/test/walk-profile.test.ts",
    "packages/cli/test/whoami-bounded-peers.test.ts",
    "packages/cli/test/workflow-acceptance-cli.test.ts",
    "packages/cli/test/workflow-command-refusal-hint.test.ts",
    "packages/cli/test/workflow-follow-refusal-hint.test.ts",
    "packages/cli/test/workspaces-3ctl-start-under-load.test.ts",
    "packages/cli/test/yrq3-daemon-kernel-refusal.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_179_files) {
    assert.ok(NO_CONFUSING_VOID_EXPRESSION_FILES.includes(relPath), `workspaces-oi4t.23.179 file missing from NO_CONFUSING_VOID_EXPRESSION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_72_files = [
    "packages/tui/test/tui-harness-project-fixture.test.ts",
    "packages/tui/test/tui-harness.test.ts",
    "packages/tui/src/main.ts",
    "packages/tui/test/daemon-answers-real.test.ts",
    "packages/tui/test/fleet-events.test.ts",
    "packages/tui/test/refresh-trailing.test.ts",
    "packages/tui/test/live-events.test.ts",
    "packages/tui/test/navigator-reskin.test.ts",
    "packages/tui/src/socket-server.ts",
    "packages/tui/test/topology-view.test.ts",
    "packages/tui/src/print-for-copy.ts",
    "packages/tui/test/cli-home-token-transport.real.test.ts",
    "packages/tui/test/founder-live-qa-correction.test.ts",
    "packages/tui/test/health-view.test.ts",
    "packages/tui/test/motion.test.ts",
    "packages/tui/test/opho-required-malformed-process.test.ts",
    "packages/tui/test/socket-collision.test.ts",
    "packages/tui/test/spec-launch-signal.test.ts",
    "packages/tui/test/activity-stream-deadline.test.ts",
    "packages/tui/test/activity-stream-response.test.ts",
    "packages/tui/test/browser-boundary-tui-render.test.ts",
    "packages/tui/test/helpers/tui-harness.ts",
    "packages/tui/test/instance-mission-control.test.ts",
    "packages/tui/test/live-events-close-race.test.ts",
    "packages/tui/test/ob79-refusal-document.test.ts",
    "packages/tui/test/opho-event-body.test.ts",
    "packages/tui/test/opho-refusal-action-process.test.ts",
    "packages/tui/test/opho-refusal-inflight.test.ts",
    "packages/tui/test/opho-refusal-process.test.ts",
    "packages/tui/test/refresh-activity.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_72_files) {
    assert.ok(NO_CONFUSING_VOID_EXPRESSION_FILES.includes(relPath), `workspaces-oi4t.23.72 file missing from NO_CONFUSING_VOID_EXPRESSION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_184_files = [
    "packages/tui/test/socket-view-query.test.ts",
    "packages/tui/test/standalone-home-token.real.test.ts",
    "packages/tui/test/tui-client-transport.test.ts",
    "packages/tui/test/y8cd-guided-recovery.test.ts",
    "packages/tui/src/daemon-client.ts",
    "packages/tui/src/live.ts",
    "packages/tui/src/local-reading.ts",
    "packages/tui/src/pulse/render-pulse.ts",
    "packages/tui/src/startup.ts",
    "packages/tui/test/cost-journey.test.ts",
    "packages/tui/test/cost-view.test.ts",
    "packages/tui/test/crash-cart-in-shell.test.ts",
    "packages/tui/test/entry-loading.test.ts",
    "packages/tui/test/explorer-absence.test.ts",
    "packages/tui/test/grapheme-backspace-process.test.ts",
    "packages/tui/test/helpers/daemon-answers.ts",
    "packages/tui/test/opho-refusal-callers.test.ts",
    "packages/tui/test/opho-required-answer.test.ts",
    "packages/tui/test/page-error-response.test.ts",
    "packages/tui/test/reading-journey.test.ts",
    "packages/tui/test/rig-presence.test.ts",
    "packages/tui/test/socket-concurrency.test.ts",
    "packages/tui/test/startup-availability.test.ts",
    "packages/tui/test/usage-hosts-journey.test.ts",
    "packages/tui/test/workflow-journey.test.ts",
    "packages/tui/test/y8cd-guided-retry-process.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_184_files) {
    assert.ok(NO_CONFUSING_VOID_EXPRESSION_FILES.includes(relPath), `workspaces-oi4t.23.184 file missing from NO_CONFUSING_VOID_EXPRESSION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_70_files = [
    "packages/ui/test/mh2-host-level.test.tsx",
    "packages/ui/test/package-install-flow.test.tsx",
    "packages/ui/test/import-flow.test.tsx",
    "packages/ui/test/snapshot-panel.test.tsx",
    "packages/ui/test/rig-status-launch-control.test.tsx",
    "packages/ui/test/query-hooks.test.tsx",
    "packages/ui/test/artifacts-navigator.test.tsx",
    "packages/ui/test/bootstrap-wizard.test.tsx",
    "packages/ui/test/rig-events.test.tsx",
    "packages/ui/test/proof-tab.test.tsx",
    "packages/ui/test/steering-tab.test.tsx",
    "packages/ui/src/components/files/FilesWorkspace.tsx",
    "packages/ui/test/settings-tab.test.tsx",
    "packages/ui/test/workspace-portfolio.test.tsx",
    "packages/ui/test/fleet-band.test.tsx",
    "packages/ui/src/components/AppShell.tsx",
    "packages/ui/src/components/specs/SpecsTreeView.tsx",
    "packages/ui/src/components/system/ClaudeCompactionPolicyForm.tsx",
    "packages/ui/test/claude-compaction-policy-form.test.tsx",
    "packages/ui/test/fleet-page.test.tsx",
    "packages/ui/test/preview-pane.test.tsx",
    "packages/ui/src/components/PackageInstallFlow.tsx",
    "packages/ui/src/components/RigNode.tsx",
    "packages/ui/src/components/project/ScopePages.tsx",
    "packages/ui/src/components/topology/TerminalPreviewPopover.tsx",
    "packages/ui/test/bundle-install-flow.test.tsx",
    "packages/ui/src/components/mission-control/views/AuditHistoryView.tsx",
  ];
  for (const relPath of slice_workspaces_oi4t_23_70_files) {
    assert.ok(NO_CONFUSING_VOID_EXPRESSION_FILES.includes(relPath), `workspaces-oi4t.23.70 file missing from NO_CONFUSING_VOID_EXPRESSION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_71_files = [
    "packages/ui/test/slice-tabs-v1.test.tsx",
    "packages/ui/test/twin-a11y-scan-cleanup.test.ts",
    "packages/ui/test/use-dismissed-seqs.test.ts",
    "packages/ui/twin/capture/a11y-scan.ts",
    "packages/ui/src/components/review/TranscriptDrillPanel.tsx",
    "packages/ui/test/library-review.test.tsx",
    "packages/ui/test/p5-subscription-toggle.test.tsx",
    "packages/ui/test/rig-graph.test.tsx",
    "packages/ui/test/use-dismissed-card-ids.test.ts",
    "packages/ui/src/components/LaunchRecoveryModal.tsx",
    "packages/ui/src/components/SnapshotPanel.tsx",
    "packages/ui/src/components/agent-images/ForkNowAction.tsx",
    "packages/ui/src/components/project/ProjectTreeView.tsx",
    "packages/ui/src/components/review/FleetPage.tsx",
    "packages/ui/src/components/slices/tabs/DecisionsTab.tsx",
    "packages/ui/test/activity-feed.test.tsx",
    "packages/ui/test/context-pack-id-roundtrip.test.tsx",
    "packages/ui/test/review-approve-scope-path.test.tsx",
    "packages/ui/test/use-completed-missions.test.ts",
    "packages/ui/test/use-scope-markdown.test.tsx",
    "packages/ui/src/components/SystemPanel.tsx",
    "packages/ui/src/components/dashboard/HostConfigCard.tsx",
    "packages/ui/src/components/for-you/Feed.tsx",
    "packages/ui/src/components/for-you/FeedCard.tsx",
    "packages/ui/src/components/mission-control/components/VerbActions.tsx",
    "packages/ui/src/components/review/EvidenceOpener.tsx",
    "packages/ui/src/components/review/MissionReviewTab.tsx",
    "packages/ui/src/components/review/SliceReviewTab.tsx",
    "packages/ui/src/components/terminal/FocusedTerminal.tsx",
    "packages/ui/src/components/topology/TerminalLauncher.tsx",
  ];
  for (const relPath of slice_workspaces_oi4t_23_71_files) {
    assert.ok(NO_CONFUSING_VOID_EXPRESSION_FILES.includes(relPath), `workspaces-oi4t.23.71 file missing from NO_CONFUSING_VOID_EXPRESSION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_180_files = [
    "packages/ui/src/components/topology/TopologyTerminalView.tsx",
    "packages/ui/src/components/topology/TopologyTreeView.tsx",
    "packages/ui/test/foryou-bare-approve-chat.test.tsx",
    "packages/ui/test/level-control.test.tsx",
    "packages/ui/test/nested-interactive.test.tsx",
    "packages/ui/test/scopepages-progress-remote-gate.test.tsx",
    "packages/ui/test/use-slice-timeline-markdown.test.tsx",
    "packages/ui/test/verb-actions-optimistic-error.test.tsx",
    "packages/ui/test/workflow-render-parity.test.tsx",
    "packages/ui/test/workflow-sse.test.ts",
    "packages/ui/src/components/BootstrapWizard.tsx",
    "packages/ui/src/components/BundleInstallFlow.tsx",
    "packages/ui/src/components/ImportFlow.tsx",
    "packages/ui/src/components/LibraryReview.tsx",
    "packages/ui/src/components/PackageDetail.tsx",
    "packages/ui/src/components/RigSpecDisplay.tsx",
    "packages/ui/src/components/SpecsWorkspace.tsx",
    "packages/ui/src/components/feed/cards/storytelling-cards.tsx",
    "packages/ui/src/components/for-you/SubscriptionToggleList.tsx",
    "packages/ui/src/components/markdown/MarkdownViewer.tsx",
    "packages/ui/src/components/project/ProofTab.tsx",
    "packages/ui/src/components/project/StoryGraph.tsx",
    "packages/ui/src/components/review/NeedsYouAccordion.tsx",
    "packages/ui/src/components/slices/tabs/AcceptanceTab.tsx",
    "packages/ui/src/components/slices/tabs/TestsVerificationTab.tsx",
    "packages/ui/src/components/slices/tabs/TimelineTab.tsx",
    "packages/ui/src/components/specs/PluginDetailPage.tsx",
    "packages/ui/src/components/specs/SkillDetailPage.tsx",
    "packages/ui/src/components/terminal/LiveTerminalProvider.tsx",
    "packages/ui/src/components/terminal/ProgressiveTerminal.tsx",
  ];
  for (const relPath of slice_workspaces_oi4t_23_180_files) {
    assert.ok(NO_CONFUSING_VOID_EXPRESSION_FILES.includes(relPath), `workspaces-oi4t.23.180 file missing from NO_CONFUSING_VOID_EXPRESSION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_181_files = [
    "packages/ui/src/components/workflow/WorkflowInstancePage.tsx",
    "packages/ui/src/hooks/usePrefersReducedMotion.ts",
    "packages/ui/test/feed-multi-host.test.tsx",
    "packages/ui/test/live-node-details.test.tsx",
    "packages/ui/test/owned-chrome-reaper.test.ts",
    "packages/ui/test/topology-archive-section.test.tsx",
    "packages/ui/test/use-files-list-focus-refetch.test.tsx",
    "packages/ui/src/components/AgentSpecValidateFlow.tsx",
    "packages/ui/src/components/BundleInspector.tsx",
    "packages/ui/src/components/KernelStatusCard.tsx",
    "packages/ui/src/components/LiveNodeDetails.tsx",
    "packages/ui/src/components/PackageList.tsx",
    "packages/ui/src/components/RigCard.tsx",
    "packages/ui/src/components/RigChatPanel.tsx",
    "packages/ui/src/components/RigStatusControl.tsx",
    "packages/ui/src/components/ThemeProvider.tsx",
    "packages/ui/src/components/ThemeSelector.tsx",
    "packages/ui/src/components/drawer-triggers/FileReferenceTrigger.tsx",
    "packages/ui/src/components/drawer-triggers/QueueItemTrigger.tsx",
    "packages/ui/src/components/drawer-triggers/SubSpecTrigger.tsx",
    "packages/ui/src/components/drawer-viewers/QueueItemViewer.tsx",
    "packages/ui/src/components/for-you/LevelControl.tsx",
    "packages/ui/src/components/for-you/UndoToast.tsx",
    "packages/ui/src/components/mission-control/components/CompactStatusRow.tsx",
    "packages/ui/src/components/preview/usePreviewPins.ts",
    "packages/ui/src/components/project/ArtifactsNavigator.tsx",
    "packages/ui/src/components/project/Lightbox.tsx",
    "packages/ui/src/components/project/ProjectMetaPrimitives.tsx",
    "packages/ui/src/components/project/ProofImageViewer.tsx",
    "packages/ui/src/components/project/WorkspacePortfolioPanel.tsx",
  ];
  for (const relPath of slice_workspaces_oi4t_23_181_files) {
    assert.ok(NO_CONFUSING_VOID_EXPRESSION_FILES.includes(relPath), `workspaces-oi4t.23.181 file missing from NO_CONFUSING_VOID_EXPRESSION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_182_files = [
    "packages/ui/src/components/review/AgentsBandView.tsx",
    "packages/ui/src/components/review/RigAgentsPage.tsx",
    "packages/ui/src/components/slices/tabs/DocsTab.tsx",
    "packages/ui/src/components/slices/tabs/TopologyTab.tsx",
    "packages/ui/src/components/specs/SpecsTable.tsx",
    "packages/ui/src/components/system/SettingsTab.tsx",
    "packages/ui/src/components/terminal/ScaleToFitTerminal.tsx",
    "packages/ui/src/components/topology/RigGroupNode.tsx",
    "packages/ui/src/components/topology/ScopePages.tsx",
    "packages/ui/src/components/topology/TopologyTableView.tsx",
    "packages/ui/src/components/topology/TopologyViewModeTabs.tsx",
    "packages/ui/src/components/workflow/InstanceTrailTimeline.tsx",
    "packages/ui/src/hooks/useActivityFeed.ts",
    "packages/ui/src/hooks/useCountUp.ts",
    "packages/ui/src/hooks/useShellViewport.ts",
    "packages/ui/src/hooks/useTopologyActivity.ts",
    "packages/ui/test/a11y-fixes.test.tsx",
    "packages/ui/test/absent-values.test.tsx",
    "packages/ui/test/acceptance-tab-enhancement.test.tsx",
    "packages/ui/test/attention-feed.test.ts",
    "packages/ui/test/bundle-no-seroval.test.ts",
    "packages/ui/test/cmux-removed-surfaces.test.tsx",
    "packages/ui/test/context-usage-ring.test.tsx",
    "packages/ui/test/error-boundary.test.tsx",
    "packages/ui/test/feed-card-no-source-type-leak.test.tsx",
    "packages/ui/test/focused-terminal-reconnect.test.tsx",
    "packages/ui/test/graphics-runtime-mark.test.tsx",
    "packages/ui/test/host-config-card.test.tsx",
    "packages/ui/test/markdown-viewer-raw-toggle.test.tsx",
    "packages/ui/test/markdown-viewer.test.tsx",
  ];
  for (const relPath of slice_workspaces_oi4t_23_182_files) {
    assert.ok(NO_CONFUSING_VOID_EXPRESSION_FILES.includes(relPath), `workspaces-oi4t.23.182 file missing from NO_CONFUSING_VOID_EXPRESSION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_183_files = [
    "packages/ui/test/opr-0.4.1.13-table-crash.test.tsx",
    "packages/ui/test/p5-2-bounce-rig-expand-persistence.test.tsx",
    "packages/ui/test/p5-slice-scope.test.tsx",
    "packages/ui/test/prooftab-state-copy.test.tsx",
    "packages/ui/test/rig-spec-display-agent-ref.test.tsx",
    "packages/ui/test/spec-display.test.tsx",
    "packages/ui/test/steeringtab-brief-state-copy.test.tsx",
    "packages/ui/test/terminal-launcher.test.tsx",
    "packages/ui/test/tests-verification-tab.test.tsx",
    "packages/ui/test/use-files-read-error.test.tsx",
    "packages/ui/test/use-mission-progress-status.test.tsx",
    "packages/ui/test/use-needs-input-seats.test.tsx",
    "packages/ui/test/use-scope-markdown-state.test.tsx",
    "packages/ui/test/verb-actions-one-click.test.tsx",
    "packages/ui/test/verb-actions-remote-host.test.tsx",
    "packages/ui/test/workflow-taken-edges.test.tsx",
    "packages/ui/test/workflow-topology-graph.test.tsx",
    "packages/ui/twin/eventsource-stub.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_183_files) {
    assert.ok(NO_CONFUSING_VOID_EXPRESSION_FILES.includes(relPath), `workspaces-oi4t.23.183 file missing from NO_CONFUSING_VOID_EXPRESSION_FILES: ${relPath}`);
  }
  for (const rel of NO_CONFUSING_VOID_EXPRESSION_FILES) {
    const cfg = await eslint.calculateConfigForFile(join(ROOT, rel));
    assert.equal(severity(cfg.rules[ruleName]), 2, `${ruleName} must be enabled at error on ${rel}`);
  }
  const probeFile = join(ROOT, NO_CONFUSING_VOID_EXPRESSION_FILES[0]);
  const original = readFileSync(probeFile, "utf8");
  const [result] = await eslint.lintText(
    `${original}\nfunction oi4tVoidTarget(): void {}\nexport const oi4tVoidArrow = (): void => oi4tVoidTarget();\n`,
    { filePath: probeFile },
  );
  assert.ok(
    result.messages.some((m) => m.ruleId === ruleName),
    `${ruleName} control must fire on concise void-returning arrow`,
  );
});

test("oi4t.23.88+: no-unnecessary-condition is enabled at error on cohort files, off on JS, and detects a violation", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const ruleName = "@typescript-eslint/no-unnecessary-condition";
  const javascript = await eslint.calculateConfigForFile(join(ROOT, "scripts/lint-eslint.mjs"));
  assert.ok(javascript.rules[ruleName] === undefined || OFF.has(severity(javascript.rules[ruleName])), `${ruleName} must stay off JavaScript`);
  assert.ok(NO_UNNECESSARY_CONDITION_FILES.length >= 706);
  const slice_workspaces_oi4t_23_88_files = [
    "packages/cli/src/commands/workflow.ts",
    "packages/cli/src/commands/up.ts",
    "packages/cli/src/commands/walk.ts",
    "packages/cli/test/refusal-hint-verbs-census.test.ts",
    "packages/cli/src/commands/context.ts",
    "packages/cli/src/commands/workflow-follow.ts",
    "packages/cli/src/commands/bootstrap.ts",
    "packages/cli/src/commands/ps.ts",
    "packages/cli/src/cli-error.ts",
    "packages/cli/src/commands/host.ts",
    "packages/cli/src/commands/send.ts",
    "packages/cli/src/lib/scope/scope-fs.ts",
    "packages/cli/src/commands/chatroom.ts",
    "packages/cli/src/commands/gateway.ts",
    "packages/cli/src/commands/queue.ts",
    "packages/cli/src/commands/whoami.ts",
    "packages/cli/src/release-surface/affected-skills.ts",
    "packages/cli/src/commands/agent-image.ts",
    "packages/cli/src/commands/bundle.ts",
    "packages/cli/src/commands/provider.ts",
    "packages/cli/src/commands/restore-check.ts",
    "packages/cli/src/commands/specs.ts",
    "packages/cli/src/commands/start.ts",
    "packages/cli/src/mcp-server.ts",
    "packages/cli/test/worktree-gc.test.ts",
    "packages/cli/src/commands/env.ts",
    "packages/cli/src/commands/plugin.ts",
    "packages/cli/src/commands/project-worker.ts",
    "packages/cli/src/commands/restore-packet.ts",
    "packages/cli/src/commands/rig.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_88_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.88 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_215_files = [
    "packages/cli/src/host-readiness.ts",
    "packages/cli/test/g2ss-response-classifier-census.test.ts",
    "packages/cli/test/package.test.ts",
    "packages/cli/test/start.test.ts",
    "packages/cli/src/ask-wake.ts",
    "packages/cli/src/commands/create.ts",
    "packages/cli/src/commands/down.ts",
    "packages/cli/src/commands/launch.ts",
    "packages/cli/src/commands/policy.ts",
    "packages/cli/src/host-selection.ts",
    "packages/cli/src/restore-packet/schema-validator.ts",
    "packages/cli/test/queue.test.ts",
    "packages/cli/test/restore-packet.test.ts",
    "packages/cli/test/scope-commands.test.ts",
    "packages/cli/test/send.test.ts",
    "packages/cli/test/setup-output.test.ts",
    "packages/cli/test/up-request-body-census.test.ts",
    "packages/cli/test/workspaces-3ctl-start-under-load.test.ts",
    "packages/cli/test/worktree-gc-self.test.ts",
    "packages/cli/src/commands/ask.ts",
    "packages/cli/src/commands/broadcast.ts",
    "packages/cli/src/commands/db.ts",
    "packages/cli/src/commands/doctor.ts",
    "packages/cli/src/commands/requirements.ts",
    "packages/cli/src/commands/scope.ts",
    "packages/cli/src/commands/setup.ts",
    "packages/cli/src/commands/slack.ts",
    "packages/cli/src/commands/status.ts",
    "packages/cli/src/commands/stream.ts",
    "packages/cli/src/commands/terminal.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_215_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.215 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_216_files = [
    "packages/cli/src/commands/topology-default-agent.ts",
    "packages/cli/src/commands/watchdog.ts",
    "packages/cli/src/commands/workflow-render.ts",
    "packages/cli/src/context-resolve.ts",
    "packages/cli/src/destroy-helpers.ts",
    "packages/cli/src/fresh-seat-accept.ts",
    "packages/cli/src/front-door.ts",
    "packages/cli/src/launchd-daemon-route.ts",
    "packages/cli/src/lib/bundle-check.ts",
    "packages/cli/src/lib/codex-auth.ts",
    "packages/cli/src/lib/context-git.ts",
    "packages/cli/src/lib/file-transfer.ts",
    "packages/cli/src/lib/walk-consumption.ts",
    "packages/cli/src/local-reading.ts",
    "packages/cli/src/restore-packet/claude-transcript-parser.ts",
    "packages/cli/src/restore-packet/codex-jsonl-parser.ts",
    "packages/cli/src/restore-packet/runtime-detect.ts",
    "packages/cli/src/shared-tui.ts",
    "packages/cli/test/atomic-text-write.test.ts",
    "packages/cli/test/chatroom.test.ts",
    "packages/cli/test/compact.test.ts",
    "packages/cli/test/config-daemon-settings-parity.test.ts",
    "packages/cli/test/config-store-extended.test.ts",
    "packages/cli/test/daemon-lifecycle.test.ts",
    "packages/cli/test/doctor.test.ts",
    "packages/cli/test/down.test.ts",
    "packages/cli/test/env-status-http-errors.test.ts",
    "packages/cli/test/front-door.test.ts",
    "packages/cli/test/hermetic-env.setup.ts",
    "packages/cli/test/mcp-server.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_216_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.216 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_217_files = [
    "packages/cli/test/ob79-health-refusal-callers-census.test.ts",
    "packages/cli/test/queue-update-metadata-reject-cli.test.ts",
    "packages/cli/test/restore.test.ts",
    "packages/cli/test/scope-approve-workspace.test.ts",
    "packages/cli/test/scope-audit-shadowed-node.test.ts",
    "packages/cli/test/scope-progress.test.ts",
    "packages/cli/test/up.test.ts",
    "packages/cli/test/vgjv-stalled-daemon-diagnosis.test.ts",
    "packages/cli/test/whoami-hc-identity.real.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_217_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.217 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_89_files = [
    "packages/cli/test/workflow-acceptance-cli.test.ts",
    "packages/cli/test/yrq3-rig-handle-refusal.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_89_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.89 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_91_files = [
    "packages/tui/src/execution/execution-model.ts",
    "packages/tui/test/daemon-answers-real.test.ts",
    "packages/tui/src/hydrate.ts",
    "packages/tui/src/render.ts",
    "packages/tui/src/daemon-client.ts",
    "packages/tui/test/s08-rig-terminal-link.test.ts",
    "packages/tui/test/standalone-home-token.real.test.ts",
    "packages/tui/src/live-events.ts",
    "packages/tui/src/main.ts",
    "packages/tui/test/slack-print-link.test.ts",
    "packages/tui/test/activity-stream-deadline.test.ts",
    "packages/tui/test/daemon-client.test.ts",
    "packages/tui/test/hydrate.test.ts",
    "packages/tui/src/refresh.ts",
    "packages/tui/src/startup.ts",
    "packages/tui/src/state.ts",
    "packages/tui/test/footer-stream-real.test.ts",
    "packages/tui/test/ob79-refusal-document.test.ts",
    "packages/tui/test/open-window.test.ts",
    "packages/tui/test/opho-refusal-census.test.ts",
    "packages/tui/test/opho-refusal-process.test.ts",
    "packages/tui/test/read-errors-words-real.test.ts",
    "packages/tui/test/seat-detail-activity-words-real.test.ts",
    "packages/tui/test/seat-detail-stub-runner-alive.test.ts",
    "packages/tui/test/tui-harness.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_91_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.91 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_90_files = [
    "packages/ui/test/rig-status-launch-control.test.tsx",
    "packages/ui/test/app-shell.test.tsx",
    "packages/ui/src/components/LibraryReview.tsx",
    "packages/ui/src/components/files/FilesWorkspace.tsx",
    "packages/ui/test/usePlugins.test.tsx",
    "packages/ui/src/components/PackageDetail.tsx",
    "packages/ui/src/components/topology/TerminalLauncher.tsx",
    "packages/ui/src/hooks/useFeedSubscriptions.ts",
    "packages/ui/test/mh2-host-level.test.tsx",
    "packages/ui/src/components/specs/PluginDetailPage.tsx",
    "packages/ui/src/components/specs/SkillDetailPage.tsx",
    "packages/ui/src/components/system/SettingsTab.tsx",
    "packages/ui/src/components/topology/HostMultiRigGraph.tsx",
    "packages/ui/src/hooks/useNodePreview.ts",
    "packages/ui/test/live-node-details.test.tsx",
    "packages/ui/test/p5-subscription-toggle.test.tsx",
    "packages/ui/test/query-hooks.test.tsx",
    "packages/ui/test/setup.ts",
    "packages/ui/src/components/RigGraph.tsx",
    "packages/ui/src/components/graphics/RuntimeMark.tsx",
    "packages/ui/src/components/project/ScopePages.tsx",
    "packages/ui/src/lib/copy-text.ts",
    "packages/ui/test/feed-card-no-source-type-leak.test.tsx",
    "packages/ui/test/level-control.test.tsx",
    "packages/ui/test/markdown-viewer.test.tsx",
    "packages/ui/test/review-needs-you-slice-ref.test.tsx",
    "packages/ui/src/components/AgentSpecReview.tsx",
    "packages/ui/src/components/RigSpecReview.tsx",
    "packages/ui/src/components/ThemeProvider.tsx",
    "packages/ui/src/components/drawer-viewers/FileViewer.tsx",
  ];
  for (const relPath of slice_workspaces_oi4t_23_90_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.90 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_218_files = [
    "packages/ui/src/components/feed/cards/storytelling-cards.tsx",
    "packages/ui/src/components/for-you/Feed.tsx",
    "packages/ui/src/components/markdown/MarkdownViewer.tsx",
    "packages/ui/src/components/preview/PreviewPane.tsx",
    "packages/ui/src/components/preview/SessionPreviewPane.tsx",
    "packages/ui/src/components/project/SteeringTab.tsx",
    "packages/ui/src/components/specs/SpecsLibraryPage.tsx",
    "packages/ui/src/components/topology/TopologyTreeView.tsx",
    "packages/ui/src/hooks/useActivityFeed.ts",
    "packages/ui/src/hooks/usePrefersReducedMotion.ts",
    "packages/ui/src/hooks/useScopeMarkdown.ts",
    "packages/ui/src/lib/attention-feed.ts",
    "packages/ui/src/lib/story-graph-model.ts",
    "packages/ui/test/dashboard-fidelity.test.tsx",
    "packages/ui/test/empty-state.test.tsx",
    "packages/ui/test/fork-now-action.test.tsx",
    "packages/ui/test/p5-human-seat-card.test.tsx",
    "packages/ui/test/p5-mission-discovery.test.tsx",
    "packages/ui/test/review-actions-and-evidence-containment.test.tsx",
    "packages/ui/test/review-intent-markdown.test.tsx",
    "packages/ui/test/slice-tabs-v1.test.tsx",
    "packages/ui/test/storytelling-feed-adapter.test.ts",
    "packages/ui/twin/capture/asciicast.ts",
    "packages/ui/twin/capture/twin-capture.ts",
    "packages/ui/src/components/BundleInspector.tsx",
    "packages/ui/src/components/KernelStatusCard.tsx",
    "packages/ui/src/components/LiveNodeDetails.tsx",
    "packages/ui/src/components/RigSpecDisplay.tsx",
    "packages/ui/src/components/SharedDetailDrawer.tsx",
    "packages/ui/src/components/WorkspaceKindBadge.tsx",
  ];
  for (const relPath of slice_workspaces_oi4t_23_218_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.218 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_219_files = [
    "packages/ui/src/components/dashboard/HostConfigCard.tsx",
    "packages/ui/src/components/dashboard/vellum/VellumDestinationCard.tsx",
    "packages/ui/src/components/for-you/FeedCard.tsx",
    "packages/ui/src/components/markdown/SyntaxHighlight.tsx",
    "packages/ui/src/components/markdown/blocks.tsx",
    "packages/ui/src/components/preview/usePreviewPins.ts",
    "packages/ui/src/components/progress/priority-rail-rule.ts",
    "packages/ui/src/components/project/StoryGraph.tsx",
    "packages/ui/src/components/review/FleetBand.tsx",
    "packages/ui/src/components/slices/tabs/AcceptanceTab.tsx",
    "packages/ui/src/components/specs/SkillsIndexPage.tsx",
    "packages/ui/src/components/terminal/FocusedTerminal.tsx",
    "packages/ui/src/components/terminal/LiveTerminalProvider.tsx",
    "packages/ui/src/components/topology/TerminalPreviewPopover.tsx",
    "packages/ui/src/components/topology/TopologyTableView.tsx",
    "packages/ui/src/components/workflow/WorkflowInstancePage.tsx",
    "packages/ui/src/hooks/useCountUp.ts",
    "packages/ui/src/hooks/useMissionProgressStatus.ts",
    "packages/ui/src/hooks/useWorkspaceName.ts",
    "packages/ui/src/lib/feed-classifier.ts",
    "packages/ui/test/damaged-row-display.test.tsx",
    "packages/ui/test/flagship-review-polish.test.tsx",
    "packages/ui/test/fleet-page.test.tsx",
    "packages/ui/test/lab-project-graphics-region.test.tsx",
    "packages/ui/test/library-review.test.tsx",
    "packages/ui/test/nested-interactive.test.tsx",
    "packages/ui/test/opr-0.4.1.13-table-crash.test.tsx",
    "packages/ui/test/p5-1-table-actions.test.tsx",
    "packages/ui/test/package-install-flow.test.tsx",
    "packages/ui/test/rig-graph.test.tsx",
  ];
  for (const relPath of slice_workspaces_oi4t_23_219_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.219 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_220_files = [
    "packages/ui/test/settings-pages.test.tsx",
    "packages/ui/test/snapshot-panel.test.tsx",
    "packages/ui/test/status-pip.test.tsx",
    "packages/ui/twin/capture/a11y-report.ts",
    "packages/ui/twin/capture/a11y-scan.ts",
    "packages/ui/twin/capture/owned-chrome.ts",
    "packages/ui/twin/fetch-stub.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_220_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.220 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_83_files = [
    "packages/daemon/src/adapters/codex-runtime-adapter.ts",
    "packages/daemon/src/adapters/pi-resume.ts",
    "packages/daemon/src/adapters/pi-runner.ts",
    "packages/daemon/src/adapters/pi-runtime-adapter.ts",
    "packages/daemon/src/adapters/restore-check-composition.ts",
    "packages/daemon/src/adapters/verified-credential-fetch.ts",
    "packages/daemon/src/domain/bootstrap-orchestrator.ts",
    "packages/daemon/src/domain/gateway/slack/slack-delivery.ts",
    "packages/daemon/src/domain/node-inventory.ts",
    "packages/daemon/src/domain/queue-repository.ts",
    "packages/daemon/src/domain/restore-orchestrator.ts",
    "packages/daemon/src/domain/rigspec-instantiator.ts",
    "packages/daemon/src/domain/rigspec-schema.ts",
    "packages/daemon/src/domain/seat-lifecycle-service.ts",
    "packages/daemon/src/domain/session-transport.ts",
    "packages/daemon/src/domain/snapshot-repository.ts",
    "packages/daemon/src/domain/spec-library-workflow-scanner.ts",
    "packages/daemon/src/domain/spec-review-service.ts",
    "packages/daemon/src/domain/user-settings/settings-store.ts",
    "packages/daemon/src/domain/workflow/workflow-projector.ts",
    "packages/daemon/src/routes/bundles.ts",
    "packages/daemon/src/routes/rigs.ts",
    "packages/daemon/src/routes/sessions.ts",
    "packages/daemon/src/server.ts",
    "packages/daemon/src/startup.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_83_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.83 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_84_files = [
    "packages/daemon/src/adapters/claude-code-adapter.ts",
    "packages/daemon/src/adapters/hc-core-watch.ts",
    "packages/daemon/src/adapters/hc-placement-names.ts",
    "packages/daemon/src/adapters/node-edg-process-executor.ts",
    "packages/daemon/src/adapters/seat-hops.ts",
    "packages/daemon/src/adapters/sqlite-edg-continuation-composition.ts",
    "packages/daemon/src/adapters/sqlite-queue-items.ts",
    "packages/daemon/src/adapters/tmux.ts",
    "packages/daemon/src/daemon-shutdown.ts",
    "packages/daemon/src/domain/agent-manifest.ts",
    "packages/daemon/src/domain/bundle/bundle-types.ts",
    "packages/daemon/src/domain/claude-compaction-enforcer.ts",
    "packages/daemon/src/domain/edg/edg-validator.ts",
    "packages/daemon/src/domain/gateway/operator-delivery-engine.ts",
    "packages/daemon/src/domain/health/health-diagnosis.ts",
    "packages/daemon/src/domain/health/health-passive-ceremony.ts",
    "packages/daemon/src/domain/restore-plan-preview.ts",
    "packages/daemon/src/domain/restore/restore-preconditions.ts",
    "packages/daemon/src/domain/review/gather.ts",
    "packages/daemon/src/domain/rig-expansion-service.ts",
    "packages/daemon/src/domain/seat-attention-reconciler.ts",
    "packages/daemon/src/domain/seat-handover-service.ts",
    "packages/daemon/src/domain/spec-live-conformance.ts",
    "packages/daemon/src/domain/workflow/workflow-runtime.ts",
    "packages/daemon/src/domain/workflow/workflow-validator.ts",
    "packages/daemon/src/routes/activity.ts",
    "packages/daemon/src/routes/rigspec.ts",
    "packages/daemon/src/routes/seat.ts",
    "packages/daemon/src/routes/up.ts",
    "packages/daemon/src/terminal/HcStreamSession.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_84_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.84 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_204_files = [
    "packages/daemon/src/adapters/claude-ask-in-modal-guard.ts",
    "packages/daemon/src/adapters/claude-rig-body-guard.ts",
    "packages/daemon/src/adapters/code-mode-executor.ts",
    "packages/daemon/src/adapters/codex-rollout-open-calls.ts",
    "packages/daemon/src/adapters/hc-seat-terminals.ts",
    "packages/daemon/src/adapters/node-worktree-inventory.ts",
    "packages/daemon/src/adapters/pi-runner-protocol.ts",
    "packages/daemon/src/adapters/pi-tui-runner.ts",
    "packages/daemon/src/adapters/stub-runtime-adapter.ts",
    "packages/daemon/src/domain/agent-activity-store.ts",
    "packages/daemon/src/domain/agent-images/agent-image-library-service.ts",
    "packages/daemon/src/domain/bundle/bundle-source-resolver.ts",
    "packages/daemon/src/domain/context-monitor.ts",
    "packages/daemon/src/domain/external-install-executor.ts",
    "packages/daemon/src/domain/fresh-seat-restore-decision.ts",
    "packages/daemon/src/domain/gateway/slack/channel-recovery.ts",
    "packages/daemon/src/domain/gateway/slack/socket-inbound.ts",
    "packages/daemon/src/domain/profile-resolver.ts",
    "packages/daemon/src/domain/proof/judgments.ts",
    "packages/daemon/src/domain/rig-spec-source-service.ts",
    "packages/daemon/src/domain/seat-identity-reconciler.ts",
    "packages/daemon/src/domain/seat-status.ts",
    "packages/daemon/src/domain/simulator-lifecycle.ts",
    "packages/daemon/src/domain/skill/skill-audit.ts",
    "packages/daemon/src/domain/startup-validation.ts",
    "packages/daemon/src/domain/stream-classification-worker.ts",
    "packages/daemon/src/domain/successor-session-launcher.ts",
    "packages/daemon/src/index.ts",
    "packages/daemon/src/routes/terminal-ws.ts",
    "packages/daemon/src/terminal/TerminalSessionBroker.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_204_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.204 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_205_files = [
    "packages/daemon/src/domain/bundle/package-manifest.ts",
    "packages/daemon/src/domain/code-mode-exec/policy.ts",
    "packages/daemon/src/domain/execution-view.ts",
    "packages/daemon/src/domain/gateway/slack/channel-map.ts",
    "packages/daemon/src/domain/gateway/slack/inbound.ts",
    "packages/daemon/src/domain/gateway/slack/queue-access.ts",
    "packages/daemon/src/domain/gateway/slack/state-store.ts",
    "packages/daemon/src/domain/graph-projection.ts",
    "packages/daemon/src/domain/health/health-checkpoints.ts",
    "packages/daemon/src/domain/install-planner.ts",
    "packages/daemon/src/domain/kernel-boot-tracker.ts",
    "packages/daemon/src/domain/policies/edge-artifact-required.ts",
    "packages/daemon/src/domain/provider/usage-across-hosts.ts",
    "packages/daemon/src/domain/resume-metadata-refresher.ts",
    "packages/daemon/src/domain/rig-teardown.ts",
    "packages/daemon/src/domain/rigspec-codec.ts",
    "packages/daemon/src/domain/rigspec-preflight.ts",
    "packages/daemon/src/domain/scope/scope-view-projection.ts",
    "packages/daemon/src/domain/seat-activity-service.ts",
    "packages/daemon/src/domain/seat-pending-renewal.ts",
    "packages/daemon/src/domain/seat-question-policy.ts",
    "packages/daemon/src/domain/slow-op-recorder.ts",
    "packages/daemon/src/domain/startup-orchestrator.ts",
    "packages/daemon/src/domain/transcript-rotation.ts",
    "packages/daemon/src/domain/view-projector.ts",
    "packages/daemon/src/domain/watchdog-auto-registration.ts",
    "packages/daemon/src/domain/workflow/edg-workflow-executor.ts",
    "packages/daemon/src/routes/gateway.ts",
    "packages/daemon/src/routes/proof.ts",
    "packages/daemon/src/routes/require-sender-identity.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_205_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.205 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_206_files = [
    "packages/daemon/src/adapters/agy-runtime-adapter.ts",
    "packages/daemon/src/adapters/bounded-probe-exec.ts",
    "packages/daemon/src/adapters/claude-resume.ts",
    "packages/daemon/src/adapters/codex-socket-supervisor-sh.ts",
    "packages/daemon/src/adapters/hc-host.ts",
    "packages/daemon/src/adapters/hc-launch-refusal.ts",
    "packages/daemon/src/adapters/hc-lifecycle.ts",
    "packages/daemon/src/adapters/hc-placement-carry.ts",
    "packages/daemon/src/adapters/hc-viewer.ts",
    "packages/daemon/src/adapters/healthz-response-body.ts",
    "packages/daemon/src/adapters/node-bundle-files.ts",
    "packages/daemon/src/adapters/node-context-usage-sources.ts",
    "packages/daemon/src/adapters/node-history-query-search.ts",
    "packages/daemon/src/adapters/node-process-table.ts",
    "packages/daemon/src/adapters/node-workspace-repository.ts",
    "packages/daemon/src/adapters/pending-renewal-runner.ts",
    "packages/daemon/src/adapters/pi-model-error-loop.ts",
    "packages/daemon/src/adapters/pi-operator-login.ts",
    "packages/daemon/src/adapters/pi-readiness.ts",
    "packages/daemon/src/routes/restore-check.ts",
    "packages/daemon/src/routes/snapshots.ts",
    "packages/daemon/src/routes/startup.ts",
    "packages/daemon/src/routes/transport.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_206_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.206 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_85_files = [
    "packages/daemon/src/adapters/remote-daemon-http.ts",
    "packages/daemon/src/adapters/retired-target-handler.ts",
    "packages/daemon/src/adapters/runner-pane-io.ts",
    "packages/daemon/src/adapters/slack-http-transport.ts",
    "packages/daemon/src/adapters/sqlite-discovery-repository.ts",
    "packages/daemon/src/adapters/sqlite-outbox-entries.ts",
    "packages/daemon/src/adapters/sqlite-queue-transitions.ts",
    "packages/daemon/src/adapters/sqlite-seat-writer.ts",
    "packages/daemon/src/adapters/sqlite-session-records.ts",
    "packages/daemon/src/adapters/stub-restore.ts",
    "packages/daemon/src/adapters/stub-runner.ts",
    "packages/daemon/src/adapters/unrepresented-seat-prompt-notice.ts",
    "packages/daemon/src/domain/agent-images/fork-image-decision.ts",
    "packages/daemon/src/domain/background-held-seat-notice.ts",
    "packages/daemon/src/domain/bundle/bundle-archive.ts",
    "packages/daemon/src/domain/bundle/bundle-content-routing.ts",
    "packages/daemon/src/domain/bundle/bundle-plugins-router.ts",
    "packages/daemon/src/domain/crash/crash-cart-discovery.ts",
    "packages/daemon/src/domain/edg-continuation/cross-host-continuation-observer.ts",
    "packages/daemon/src/domain/edg-continuation/edg-continuation-service.ts",
    "packages/daemon/src/domain/event-loop-monitor.ts",
    "packages/daemon/src/domain/feed/attention-aggregator.ts",
    "packages/daemon/src/domain/finite-telemetry.ts",
    "packages/daemon/src/domain/gateway/connections-projection.ts",
    "packages/daemon/src/domain/gateway/delivery-rules-engine.ts",
    "packages/daemon/src/domain/gateway/human-readiness.ts",
    "packages/daemon/src/domain/gateway/human-registry.ts",
    "packages/daemon/src/domain/gateway/slack/outbound-driver.ts",
    "packages/daemon/src/domain/gateway/slack/slack-subsystem.ts",
    "packages/daemon/src/domain/gateway/transport.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_85_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.85 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_207_files = [
    "packages/daemon/src/domain/health/health-policy.ts",
    "packages/daemon/src/domain/idle-seat-alert-notice.ts",
    "packages/daemon/src/domain/model-divergence/current-generation-record.ts",
    "packages/daemon/src/domain/model-divergence/model-divergence-monitor.ts",
    "packages/daemon/src/domain/native-resume-probe.ts",
    "packages/daemon/src/domain/node-launcher.ts",
    "packages/daemon/src/domain/plugin-discovery-service.ts",
    "packages/daemon/src/domain/policies/artifact-pool-ready.ts",
    "packages/daemon/src/domain/policies/periodic-reminder.ts",
    "packages/daemon/src/domain/policies/workflow-keepalive.ts",
    "packages/daemon/src/domain/post-restart-notifier.ts",
    "packages/daemon/src/domain/provider/claude-auth-status-reader.ts",
    "packages/daemon/src/domain/provider/codex/codex-profile-preflight.ts",
    "packages/daemon/src/domain/provider/codex/codex-seat-home.ts",
    "packages/daemon/src/domain/provider/provider-service-impl.ts",
    "packages/daemon/src/domain/ps-projection.ts",
    "packages/daemon/src/domain/queue/queue-waiting.ts",
    "packages/daemon/src/domain/requirements-probe.ts",
    "packages/daemon/src/domain/restore-check-service.ts",
    "packages/daemon/src/domain/resume-token-validation.ts",
    "packages/daemon/src/domain/review/fleet-compose.ts",
    "packages/daemon/src/domain/rig-repository.ts",
    "packages/daemon/src/domain/rigspec-exporter.ts",
    "packages/daemon/src/domain/scope/node-file.ts",
    "packages/daemon/src/domain/seat-delivery-guard.ts",
    "packages/daemon/src/domain/seat-mcp-servers.ts",
    "packages/daemon/src/domain/seat-messaging/message-pump.ts",
    "packages/daemon/src/domain/seat-model-error-loop-notice.ts",
    "packages/daemon/src/domain/seat-restart-in-place.ts",
    "packages/daemon/src/domain/seat-structural-activity-service.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_207_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.207 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_208_files = [
    "packages/daemon/src/domain/seats-waiting-on-input.ts",
    "packages/daemon/src/domain/service-orchestrator.ts",
    "packages/daemon/src/domain/session-reconciler.ts",
    "packages/daemon/src/domain/terminal/terminal-service.ts",
    "packages/daemon/src/domain/transcript-store.ts",
    "packages/daemon/src/domain/watchdog-registration.ts",
    "packages/daemon/src/domain/watchdog-scheduler.ts",
    "packages/daemon/src/domain/whoami-service.ts",
    "packages/daemon/src/domain/workflow/project-lifecycle-compiler.ts",
    "packages/daemon/src/domain/workspace/project-read.ts",
    "packages/daemon/src/domain/workspace/project-registration.ts",
    "packages/daemon/src/domain/worktree-sweep-service.ts",
    "packages/daemon/src/routes/agent-images.ts",
    "packages/daemon/src/routes/bootstrap.ts",
    "packages/daemon/src/routes/files.ts",
    "packages/daemon/src/routes/messages.ts",
    "packages/daemon/src/routes/mission-control.ts",
    "packages/daemon/src/routes/plugins.ts",
    "packages/daemon/src/routes/queue.ts",
    "packages/daemon/src/routes/scope-approve.ts",
    "packages/daemon/src/routes/skills.ts",
    "packages/daemon/src/routes/slices.ts",
    "packages/daemon/src/routes/spec-library.ts",
    "packages/daemon/src/routes/whoami.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_208_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.208 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_86_files = [
    "packages/daemon/test/claude-answered-prompt-hooks.test.ts",
    "packages/daemon/test/claude-runtime-adapter.test.ts",
    "packages/daemon/test/codex-process-home-readers-wiring.test.ts",
    "packages/daemon/test/codex-record-identity-wiring.test.ts",
    "packages/daemon/test/delivery-review-long.real.test.ts",
    "packages/daemon/test/domain-host-compat-census.test.ts",
    "packages/daemon/test/git-worktree-shim.test.ts",
    "packages/daemon/test/helpers/catalog-git-port-census.ts",
    "packages/daemon/test/helpers/hc-connection-census.ts",
    "packages/daemon/test/helpers/hc-scratch.ts",
    "packages/daemon/test/helpers/scenario-real-deps.ts",
    "packages/daemon/test/helpers/scoped-delete-census.ts",
    "packages/daemon/test/helpers/source-walk-detector.ts",
    "packages/daemon/test/helpers/started-child.ts",
    "packages/daemon/test/of286-model-error-loop.test.ts",
    "packages/daemon/test/private-core-guard-census.test.ts",
    "packages/daemon/test/ps-summary-stall-red.test.ts",
    "packages/daemon/test/queue-cross-host-handoff.test.ts",
    "packages/daemon/test/restore-check-own-row-agreement.test.ts",
    "packages/daemon/test/restore-orchestrator.test.ts",
    "packages/daemon/test/runner-pane-resize.real.test.ts",
    "packages/daemon/test/runner-pane-width.real.test.ts",
    "packages/daemon/test/runtime-seat-decisions.test.ts",
    "packages/daemon/test/seat-handover-sources-e2e.test.ts",
    "packages/daemon/test/seat-launch-preview-source.integration.test.ts",
    "packages/daemon/test/seat-message-crash.real.test.ts",
    "packages/daemon/test/server.test.ts",
    "packages/daemon/test/spec-library-starters.test.ts",
    "packages/daemon/test/views-routes.test.ts",
    "packages/daemon/test/watchdog-pre-attempt-refusal-census.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_86_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.86 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_209_files = [
    "packages/daemon/test/agent-image-source-cwd.test.ts",
    "packages/daemon/test/authorization-never-echoed-census.test.ts",
    "packages/daemon/test/builtin-team-providers.test.ts",
    "packages/daemon/test/bundle-conflict-detector.test.ts",
    "packages/daemon/test/claude-resume.test.ts",
    "packages/daemon/test/codex-hc-self-report.real.test.ts",
    "packages/daemon/test/codex-resume-final-native.test.ts",
    "packages/daemon/test/fixture-dir-guard.test.ts",
    "packages/daemon/test/harnesstax-pi-tui.test.ts",
    "packages/daemon/test/harnesstax-shipped-mcp-servers-census.test.ts",
    "packages/daemon/test/helpers/delivery-review-harness.ts",
    "packages/daemon/test/helpers/eval-paired-live-arm.ts",
    "packages/daemon/test/helpers/eval-rig-session.ts",
    "packages/daemon/test/helpers/lifecycle-ops-daemon.ts",
    "packages/daemon/test/helpers/orphan-reaper.ts",
    "packages/daemon/test/helpers/scenario-daemon.ts",
    "packages/daemon/test/host-memory-watch.test.ts",
    "packages/daemon/test/kernel-rig-spec-validate-census.test.ts",
    "packages/daemon/test/message-pump-census.real.test.ts",
    "packages/daemon/test/pocg27-slice8a-time-values.test.ts",
    "packages/daemon/test/provider-read-model.test.ts",
    "packages/daemon/test/qdlz-runner-refusals.test.ts",
    "packages/daemon/test/refocus-occupant-baseline.test.ts",
    "packages/daemon/test/restore-own-row-fallback.test.ts",
    "packages/daemon/test/rigspec-routes.test.ts",
    "packages/daemon/test/runner-interrupt-orphans.real.test.ts",
    "packages/daemon/test/s23-silent-erasure.test.ts",
    "packages/daemon/test/seat-posture-startup.real.test.ts",
    "packages/daemon/test/test-listen-loopback-census.test.ts",
    "packages/daemon/test/workflow-deadline.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_209_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.209 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_210_files = [
    "packages/daemon/test/agent-ref-guard-census.test.ts",
    "packages/daemon/test/attach-terminal-activity-and-work.test.ts",
    "packages/daemon/test/aykx-slash-command-delivery.real.test.ts",
    "packages/daemon/test/browser-boundary-listener.test.ts",
    "packages/daemon/test/ckoha-lease-probe-off-loop.test.ts",
    "packages/daemon/test/claude-activity-hook-delivery.test.ts",
    "packages/daemon/test/claude-interactive-isolation.test.ts",
    "packages/daemon/test/claude-interactive-launch.test.ts",
    "packages/daemon/test/claude-launch-guard-census.test.ts",
    "packages/daemon/test/claude-native-wiring.test.ts",
    "packages/daemon/test/claude-remote-control-launch.test.ts",
    "packages/daemon/test/codex-gate-current-session.real.test.ts",
    "packages/daemon/test/codex-open-calls-startup.real.test.ts",
    "packages/daemon/test/codex-seat-socket.real.test.ts",
    "packages/daemon/test/compaction-lease-hold.test.ts",
    "packages/daemon/test/compaction-pump.real.test.ts",
    "packages/daemon/test/compaction-pump.test.ts",
    "packages/daemon/test/consumer-pump-crash.real.test.ts",
    "packages/daemon/test/create-app-missing-queued-connection.test.ts",
    "packages/daemon/test/seat-composition-census.test.ts",
    "packages/daemon/test/seat-handover-sources.test.ts",
    "packages/daemon/test/session-records-wiring.test.ts",
    "packages/daemon/test/session-source-fork.test.ts",
    "packages/daemon/test/settings-keys-surface.test.ts",
    "packages/daemon/test/startup-pump.test.ts",
    "packages/daemon/test/startup.test.ts",
    "packages/daemon/test/stub-runner-clock.test.ts",
    "packages/daemon/test/terminal-ws-hc.test.ts",
    "packages/daemon/test/wait-timeout-census.test.ts",
    "packages/daemon/test/yaml-import-replaces-stopped-generation.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_210_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.210 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_211_files = [
    "packages/daemon/test/cross-host-messages.real.test.ts",
    "packages/daemon/test/darwin-process-facts.test.ts",
    "packages/daemon/test/demo-fixture.test.ts",
    "packages/daemon/test/domain-sql-row-dto-census.test.ts",
    "packages/daemon/test/edg-continuation-cross-host.test.ts",
    "packages/daemon/test/eval-rig-session.test.ts",
    "packages/daemon/test/exact-session-probe.test.ts",
    "packages/daemon/test/execution-view-responsive.test.ts",
    "packages/daemon/test/f019-seat-writer-ownership-census.test.ts",
    "packages/daemon/test/factory-rsi-starter.test.ts",
    "packages/daemon/test/fork-hexagonal-boundary.test.ts",
    "packages/daemon/test/g19-reference-resolution.test.ts",
    "packages/daemon/test/harnesstax-agents-seat-home.test.ts",
    "packages/daemon/test/hc-private-core.ts",
    "packages/daemon/test/hc-seat-lost-last-terminal.real.test.ts",
    "packages/daemon/test/hc-unconfirmed-send.real.test.ts",
    "packages/daemon/test/hc-version-swap.real.test.ts",
    "packages/daemon/test/health-passive-ceremony.test.ts",
    "packages/daemon/test/helpers/compaction-pump-daemon.ts",
    "packages/daemon/test/helpers/credential-exposure-scanner.ts",
    "packages/daemon/test/helpers/eval-paired-rig-driver.ts",
    "packages/daemon/test/helpers/eval-ref-resolution.ts",
    "packages/daemon/test/helpers/fixture-dir-guard.ts",
    "packages/daemon/test/helpers/fork-hexagonal-boundary.ts",
    "packages/daemon/test/helpers/hermetic-env.ts",
    "packages/daemon/test/helpers/lifecycle-ops-run.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_211_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.211 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_87_files = [
    "packages/daemon/test/helpers/scenario-schema.ts",
    "packages/daemon/test/helpers/wait-timeout.ts",
    "packages/daemon/test/herdr-app-provider.real.test.ts",
    "packages/daemon/test/host-memory-kill-hermetic-census.test.ts",
    "packages/daemon/test/host-wiring-census.test.ts",
    "packages/daemon/test/hosts-registry-path-census.test.ts",
    "packages/daemon/test/image-capturer-unused-deps-census.test.ts",
    "packages/daemon/test/keep-capture-on-kill-failure.test.ts",
    "packages/daemon/test/kernel-provisioning.test.ts",
    "packages/daemon/test/lwpv-busy-grace.test.ts",
    "packages/daemon/test/lwpv-lock-pruning.test.ts",
    "packages/daemon/test/message-pump-crash.real.test.ts",
    "packages/daemon/test/mission-control-read-layer-no-db-census.test.ts",
    "packages/daemon/test/node-launcher-u12d-contract-census.test.ts",
    "packages/daemon/test/non-interruptive.test.ts",
    "packages/daemon/test/of22-review-leftovers.test.ts",
    "packages/daemon/test/pi-activity-generation.test.ts",
    "packages/daemon/test/pi-runner-hostile-error.real.test.ts",
    "packages/daemon/test/pi-shell-launch-native.test.ts",
    "packages/daemon/test/plugins-routes.test.ts",
    "packages/daemon/test/pocg27-slice1-time-values.test.ts",
    "packages/daemon/test/pocg27-slice4b-time-values.test.ts",
    "packages/daemon/test/pod-rigspec-instantiator.test.ts",
    "packages/daemon/test/progress-review-done-coherence.test.ts",
    "packages/daemon/test/prompt-answer-delivery.test.ts",
    "packages/daemon/test/proof-judgments.test.ts",
    "packages/daemon/test/public-world-pack.test.ts",
    "packages/daemon/test/queue-cross-host-br1.test.ts",
    "packages/daemon/test/queue-cross-host-target-repo.test.ts",
    "packages/daemon/test/queue-list-compact.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_87_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.87 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_212_files = [
    "packages/daemon/test/queue-target-repo-invalid.test.ts",
    "packages/daemon/test/queue-target-repo-rule.test.ts",
    "packages/daemon/test/queue-wake-pump.real.test.ts",
    "packages/daemon/test/queue-write-reconciliation.test.ts",
    "packages/daemon/test/restore-check-predicts-gates.test.ts",
    "packages/daemon/test/restore-check-running-sessions.test.ts",
    "packages/daemon/test/restore-fresh-advice-rig-handle.test.ts",
    "packages/daemon/test/restore-own-row-review-fixes.test.ts",
    "packages/daemon/test/restore-plan-parity.test.ts",
    "packages/daemon/test/restore-removed-seat.test.ts",
    "packages/daemon/test/retry-first-start.test.ts",
    "packages/daemon/test/rig-add-culture.test.ts",
    "packages/daemon/test/rig-down-then-up-duplicates.test.ts",
    "packages/daemon/test/rig-expansion-no-db-census.test.ts",
    "packages/daemon/test/rig-lifecycle-route.test.ts",
    "packages/daemon/test/rig-lifecycle-u12d-contract.test.ts",
    "packages/daemon/test/rig-repository-connection-migration-census.test.ts",
    "packages/daemon/test/rig-repository-handle-census.test.ts",
    "packages/daemon/test/rig-repository.test.ts",
    "packages/daemon/test/rigspec-instantiator.test.ts",
    "packages/daemon/test/runner-hc-status.real.test.ts",
    "packages/daemon/test/runner-line-echo.real.test.ts",
    "packages/daemon/test/runner-pane-frame.real.test.ts",
    "packages/daemon/test/runner-pane-guard.real.test.ts",
    "packages/daemon/test/runner-pane-guard.test.ts",
    "packages/daemon/test/runner-pane-sigkill-keep.real.test.ts",
    "packages/daemon/test/runner-title.real.test.ts",
    "packages/daemon/test/same-connection-guards-census.test.ts",
    "packages/daemon/test/scenario-report.test.ts",
    "packages/daemon/test/scope-audit-parity-census.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_212_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.212 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_213_files = [
    "packages/daemon/test/scope-view-projection.test.ts",
    "packages/daemon/test/seat-contract.test.ts",
    "packages/daemon/test/seat-gate-crash.real.test.ts",
    "packages/daemon/test/seat-handover-planner.test.ts",
    "packages/daemon/test/seat-handover-pump.real.test.ts",
    "packages/daemon/test/seat-hc-status.real.test.ts",
    "packages/daemon/test/seat-identity-lifecycle-ops.real.test.ts",
    "packages/daemon/test/seat-inventory-binding-census.test.ts",
    "packages/daemon/test/seat-lifecycle-route.test.ts",
    "packages/daemon/test/seat-lifecycle-service.test.ts",
    "packages/daemon/test/seat-lifecycle-set-model-resume-e2e.test.ts",
    "packages/daemon/test/seat-message-compaction-restart.test.ts",
    "packages/daemon/test/seat-skill-drift.test.ts",
    "packages/daemon/test/seat-status.test.ts",
    "packages/daemon/test/send-prompt-guard.test.ts",
    "packages/daemon/test/session-transport-broadcast.real.test.ts",
    "packages/daemon/test/session-transport-shell-verify.test.ts",
    "packages/daemon/test/session-transport.test.ts",
    "packages/daemon/test/shrink-exited-session.test.ts",
    "packages/daemon/test/skill-refs-membership-chain.test.ts",
    "packages/daemon/test/slack-channel-map-wire.test.ts",
    "packages/daemon/test/slack-socket-inbound.test.ts",
    "packages/daemon/test/startup-orchestrator.test.ts",
    "packages/daemon/test/startup-pump.real.test.ts",
    "packages/daemon/test/startup-submit-confirmation.test.ts",
    "packages/daemon/test/startup-wiring-pins.test.ts",
    "packages/daemon/test/stub-runner-activity-e2e.test.ts",
    "packages/daemon/test/stub-runner-compaction-e2e.test.ts",
    "packages/daemon/test/stub-runner-determinism.test.ts",
    "packages/daemon/test/stub-runner-restore-e2e.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_213_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.213 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_214_files = [
    "packages/daemon/test/stub-runner-slow-output-e2e.test.ts",
    "packages/daemon/test/sync-child-process-bound-census.test.ts",
    "packages/daemon/test/terminal-pipe-utf8.test.ts",
    "packages/daemon/test/terminal-session-broker.test.ts",
    "packages/daemon/test/terminal-ws-route.test.ts",
    "packages/daemon/test/tmux-capture-pane-text-error.test.ts",
    "packages/daemon/test/tmux-exec-transport-native.test.ts",
    "packages/daemon/test/tmux-launch-line-widgets.test.ts",
    "packages/daemon/test/tmux-launch-secret-channel.test.ts",
    "packages/daemon/test/tmux-pane-cwd-native.test.ts",
    "packages/daemon/test/tmux-parent-env-hook-native.test.ts",
    "packages/daemon/test/tmux-session-env-native.test.ts",
    "packages/daemon/test/tmux-session-names-native.test.ts",
    "packages/daemon/test/transcript-batched-capture-native.test.ts",
    "packages/daemon/test/transcript-boundary-dedup.test.ts",
    "packages/daemon/test/transcript-capture-native.test.ts",
    "packages/daemon/test/transcript-seat-env-native.test.ts",
    "packages/daemon/test/unclaim-older-row.test.ts",
    "packages/daemon/test/unclaim-terminal-row.test.ts",
    "packages/daemon/test/urgent-steer-queue-mn5k.test.ts",
    "packages/daemon/test/walk-consumption-primitives.test.ts",
    "packages/daemon/test/web-ui-default-off.test.ts",
    "packages/daemon/test/workflow-bound-rig.test.ts",
    "packages/daemon/test/workflow-keepalive-policy.test.ts",
    "packages/daemon/test/zylv-native-committed-wake.test.ts",
    "packages/daemon/test/zylv-native-fallback-node.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_214_files) {
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.214 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
  }
  for (const rel of NO_UNNECESSARY_CONDITION_FILES) {
    const cfg = await eslint.calculateConfigForFile(join(ROOT, rel));
    assert.equal(severity(cfg.rules[ruleName]), 2, `${ruleName} must be enabled at error on ${rel}`);
  }
  const probeFile = join(ROOT, NO_UNNECESSARY_CONDITION_FILES[0]);
  const original = readFileSync(probeFile, "utf8");
  const [result] = await eslint.lintText(
    `${original}\nexport function oi4tUcProbe(x: { a: number }): number { return x ? x.a : 0; }\n`,
    { filePath: probeFile },
  );
  assert.ok(
    result.messages.some((m) => m.ruleId === ruleName),
    `${ruleName} control must fire on always-truthy object condition`,
  );
});

test("oi4t.23.79+: no-empty-function is enabled at error on cohort files, off on JS, and detects a violation", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const ruleName = "@typescript-eslint/no-empty-function";
  const javascript = await eslint.calculateConfigForFile(join(ROOT, "scripts/lint-eslint.mjs"));
  assert.ok(javascript.rules[ruleName] === undefined || OFF.has(severity(javascript.rules[ruleName])), `${ruleName} must stay off JavaScript`);
  assert.ok(NO_EMPTY_FUNCTION_FILES.length >= 718);
  const slice_workspaces_oi4t_23_79_files = [
    "packages/cli/test/home-daemon-paths.test.ts",
    "packages/cli/test/ob79-refusal-document.test.ts",
    "packages/cli/test/ob79-closeout-gaps-13-16.test.ts",
    "packages/cli/test/ui.test.ts",
    "packages/cli/test/hwzc-withheld-credential-refusal.test.ts",
    "packages/cli/test/check-abi.test.ts",
    "packages/cli/test/cmdh-daemon-start-pending.test.ts",
    "packages/cli/test/seat-lifecycle-verbs.test.ts",
    "packages/cli/test/t90u-destroy-other-live-db.test.ts",
    "packages/cli/test/ob79-health-refusal-callers-census.test.ts",
    "packages/cli/test/ps-resources.test.ts",
    "packages/cli/test/routing-registry-reads.test.ts",
    "packages/cli/test/send.test.ts",
    "packages/cli/test/start.test.ts",
    "packages/cli/test/up.test.ts",
    "packages/cli/test/0xcq-doctor-owner-check.test.ts",
    "packages/cli/test/bundle-behaviour-command.test.ts",
    "packages/cli/test/compact-plan-inventory-http.test.ts",
    "packages/cli/test/vgjv-stalled-daemon-diagnosis.test.ts",
    "packages/cli/test/bootstrap.test.ts",
    "packages/cli/test/down-remote-outcome.test.ts",
    "packages/cli/test/down.test.ts",
    "packages/cli/test/ob79-7-human-refusal.test.ts",
    "packages/cli/test/compact.test.ts",
    "packages/cli/test/context-local-install-failure.test.ts",
    "packages/cli/test/crash-cart-command.test.ts",
    "packages/cli/test/destroy-enumeration-failure.real.test.ts",
    "packages/cli/test/destroy-hc.real.test.ts",
    "packages/cli/test/destroy-hc.test.ts",
    "packages/cli/test/launch.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_79_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.79 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_197_files = [
    "packages/cli/test/queue-write-receipt.test.ts",
    "packages/cli/test/restore-check.test.ts",
    "packages/cli/test/roster.test.ts",
    "packages/cli/test/setup.test.ts",
    "packages/cli/test/write-outcome-unknown.test.ts",
    "packages/cli/test/add-remove-timeout.test.ts",
    "packages/cli/test/bootstrap-http-errors.test.ts",
    "packages/cli/test/clkz-redirect-withheld.test.ts",
    "packages/cli/test/command-status-evidence.test.ts",
    "packages/cli/test/config.test.ts",
    "packages/cli/test/daemon-lifecycle-event-loop.test.ts",
    "packages/cli/test/daemon-lifecycle.test.ts",
    "packages/cli/test/destroy-target-refusal.test.ts",
    "packages/cli/test/doctor-executor.test.ts",
    "packages/cli/src/daemon-lifecycle.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_197_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.197 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_80_files = [
    "packages/cli/test/down-folder.test.ts",
    "packages/cli/test/helpers/send-file-driver.ts",
    "packages/cli/test/of288-command-delimiting.test.ts",
    "packages/cli/test/project.test.ts",
    "packages/cli/test/proof.test.ts",
    "packages/cli/test/ps-scope-metadata.test.ts",
    "packages/cli/test/queue-forwarded-response-outcome.test.ts",
    "packages/cli/test/queue-update-metadata-reject-cli.test.ts",
    "packages/cli/test/seat-stop-paths-guard.test.ts",
    "packages/cli/test/seat.test.ts",
    "packages/cli/test/shared-docs-follows-openrig-home.test.ts",
    "packages/cli/test/shared-tui.test.ts",
    "packages/cli/test/workflow-errors.test.ts",
    "packages/cli/test/yrq3-down-resolution-refusal.test.ts",
    "packages/cli/test/yrq3-rig-handle-refusal.test.ts",
    "packages/cli/src/client.ts",
    "packages/cli/src/commands/project-jev.ts",
    "packages/cli/test/0c8n-human-health-refusal.test.ts",
    "packages/cli/test/6u1l-7-guards.test.ts",
    "packages/cli/test/b8-probe-honesty.test.ts",
    "packages/cli/test/bootstrap-source-paths.test.ts",
    "packages/cli/test/bundle-behaviour-link.test.ts",
    "packages/cli/test/bundle-check.test.ts",
    "packages/cli/test/bundle-link-commands.test.ts",
    "packages/cli/test/chatroom.test.ts",
    "packages/cli/test/config-reset-failure.test.ts",
    "packages/cli/test/context-add-yaml-name.test.ts",
    "packages/cli/test/context-auto-start.test.ts",
    "packages/cli/test/context-pack-add-ref-safety.test.ts",
    "packages/cli/test/d14-loud-queue-transport-failure.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_80_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.80 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_198_files = [
    "packages/cli/test/daemon-blocked-connection.test.ts",
    "packages/cli/test/daemon-stop-outcome.test.ts",
    "packages/cli/test/doctor-host-readiness.test.ts",
    "packages/cli/test/doctor-seat-guard.test.ts",
    "packages/cli/test/doctor-seat-path-head.test.ts",
    "packages/cli/test/doctor-slack-secrets.test.ts",
    "packages/cli/test/doctor-spec-conformance.test.ts",
    "packages/cli/test/doctor-vendored-plugins.test.ts",
    "packages/cli/test/doctor.test.ts",
    "packages/cli/test/env-status-http-errors.test.ts",
    "packages/cli/test/export-import.test.ts",
    "packages/cli/test/hc-health.test.ts",
    "packages/cli/test/home-token-sites-census.test.ts",
    "packages/cli/test/library-list-http-errors.test.ts",
    "packages/cli/test/n2rl-destroy-live-db.test.ts",
    "packages/cli/test/ob79-11-closeout-tail.test.ts",
    "packages/cli/test/ob79-group-k-refusal.test.ts",
    "packages/cli/test/proof-project-flag.test.ts",
    "packages/cli/test/ps-compact.test.ts",
    "packages/cli/test/queue-cross-host-cli.test.ts",
    "packages/cli/test/queue-id-compatibility.test.ts",
    "packages/cli/test/send-file-process.test.ts",
    "packages/cli/test/session-admin-auth-headers.test.ts",
    "packages/cli/test/slack-cutover-cli.test.ts",
    "packages/cli/test/specs-alias.test.ts",
    "packages/cli/test/sweep-c-config-boot-key-notice.test.ts",
    "packages/cli/test/terminal-token-verbs.test.ts",
    "packages/cli/test/terminal.test.ts",
    "packages/cli/test/transcript-read-token-census.test.ts",
    "packages/cli/test/transcript-startup-config.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_198_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.198 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_199_files = [
    "packages/cli/test/tui-command.test.ts",
    "packages/cli/test/walk.test.ts",
    "packages/cli/test/workflow-bound-rig-cli.test.ts",
    "packages/cli/test/workflow-follow-refusal-hint.test.ts",
    "packages/cli/test/workflow-follow.test.ts",
    "packages/cli/test/workflow-render.test.ts",
    "packages/cli/test/workflow-status.test.ts",
    "packages/cli/test/workspaces-3ctl-start-under-load.test.ts",
    "packages/cli/src/node-runtime-gate.ts",
    "packages/cli/test/add.test.ts",
    "packages/cli/test/agent-image.test.ts",
    "packages/cli/test/ask-wake-cli.test.ts",
    "packages/cli/test/browser-boundary-cli-render.test.ts",
    "packages/cli/test/bundle-refusal-hint.test.ts",
    "packages/cli/test/bundle.test.ts",
    "packages/cli/test/claude-versioned-attention.test.ts",
    "packages/cli/test/client-endpoint.test.ts",
    "packages/cli/test/clkz-refusal-output.test.ts",
    "packages/cli/test/config-daemon-settings-parity.test.ts",
    "packages/cli/test/config-store-extended.test.ts",
    "packages/cli/test/configuration-remaining-refusal.test.ts",
    "packages/cli/test/context-refusal-hint.test.ts",
    "packages/cli/test/context-work-install.test.ts",
    "packages/cli/test/d3a7-daemon-status-schema.test.ts",
    "packages/cli/test/daemon-start-identity.test.ts",
    "packages/cli/test/daemon-start-port.test.ts",
    "packages/cli/test/daemon-status-json.test.ts",
    "packages/cli/test/daemon-status-three-state.test.ts",
    "packages/cli/test/destroy-enumeration-failure.test.ts",
    "packages/cli/test/destroy-tmux-removed.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_199_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.199 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_200_files = [
    "packages/cli/test/destroy.test.ts",
    "packages/cli/test/env-summary-http-errors.test.ts",
    "packages/cli/test/expand.test.ts",
    "packages/cli/test/fix3-previous-gates.test.ts",
    "packages/cli/test/fork.test.ts",
    "packages/cli/test/g2ss-health-probes.test.ts",
    "packages/cli/test/gateway-refusal-hint.test.ts",
    "packages/cli/test/graph-command.test.ts",
    "packages/cli/test/heartbeat-proof-timezone.test.ts",
    "packages/cli/test/heartbeat.test.ts",
    "packages/cli/test/host-ipv6-status.test.ts",
    "packages/cli/test/host.test.ts",
    "packages/cli/test/human.test.ts",
    "packages/cli/test/import-running-name-render.test.ts",
    "packages/cli/test/local-origin.test.ts",
    "packages/cli/test/lwx3-peer-refusal.test.ts",
    "packages/cli/test/ng4h-owner-retry.test.ts",
    "packages/cli/test/node-support.test.ts",
    "packages/cli/test/openrig-compat.test.ts",
    "packages/cli/test/outbox-wait-reason-tvpn.test.ts",
    "packages/cli/test/package-refusal-hint.test.ts",
    "packages/cli/test/project-worker-entry.test.ts",
    "packages/cli/test/provider-usage-across-hosts.test.ts",
    "packages/cli/test/ps.test.ts",
    "packages/cli/test/qdlz-host-doctor.test.ts",
    "packages/cli/test/queue-destination-advisory.test.ts",
    "packages/cli/test/queue-not-found-guidance.test.ts",
    "packages/cli/test/queue.test.ts",
    "packages/cli/test/rsi.test.ts",
    "packages/cli/test/s4jl-destroy-ownership.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_200_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.200 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_201_files = [
    "packages/cli/test/scope-commands.test.ts",
    "packages/cli/test/scope-fs.test.ts",
    "packages/cli/test/seat-auto-start-guard.test.ts",
    "packages/cli/test/slack-verify-transport.test.ts",
    "packages/cli/test/specs-refusal-hint.test.ts",
    "packages/cli/test/specs.test.ts",
    "packages/cli/test/terminal-open-budget.test.ts",
    "packages/cli/test/up-pane-tail-render.test.ts",
    "packages/cli/test/up-running-name-render.test.ts",
    "packages/cli/test/wake-after-invalid-duration.test.ts",
    "packages/cli/test/walk-profile.test.ts",
    "packages/cli/test/workflow-follow-connect-deadline.test.ts",
    "packages/cli/test/write-outcome-reads-and-wrappers.test.ts",
    "packages/cli/test/yet9-queue-fallback-cli.test.ts",
    "packages/cli/test/yrq3-daemon-kernel-refusal.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_201_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.201 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_82_files = [
    "packages/tui/test/opho-required-answer.test.ts",
    "packages/tui/test/y8cd-guided-recovery.test.ts",
    "packages/tui/test/fleet-events.test.ts",
    "packages/tui/test/live.test.ts",
    "packages/tui/test/live-quiet-refresh.test.ts",
    "packages/tui/test/usage-hosts-journey.test.ts",
    "packages/tui/test/entry-loading.test.ts",
    "packages/tui/test/opho-refusal-startup.test.ts",
    "packages/tui/test/startup-diagnostic-details.test.ts",
    "packages/tui/test/spec-graph-launch.test.ts",
    "packages/tui/test/startup-availability.test.ts",
    "packages/tui/test/crash-cart-restore-lifecycle.test.ts",
    "packages/tui/test/opho-refusal-action.test.ts",
    "packages/tui/test/refresh-trailing.test.ts",
    "packages/tui/test/spec-and-startup-words.test.ts",
    "packages/tui/test/blocker-enrichment.test.ts",
    "packages/tui/test/cost-journey.test.ts",
    "packages/tui/test/live-events.test.ts",
    "packages/tui/test/usage-journey.test.ts",
    "packages/tui/src/daemon-client.ts",
    "packages/tui/src/live-events.ts",
    "packages/tui/src/page-read.ts",
    "packages/tui/test/footer-stream.test.ts",
    "packages/tui/test/home-end-keys.test.ts",
    "packages/tui/test/local-reading-selection.test.ts",
    "packages/tui/test/navigation-continuity.test.ts",
    "packages/tui/src/main.ts",
    "packages/tui/test/address-from-any-page.test.ts",
    "packages/tui/test/browser-boundary-tui-render.test.ts",
    "packages/tui/test/daemon-down-mid-session.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_82_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.82 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_203_files = [
    "packages/tui/test/drill-rereads-unknown-name.test.ts",
    "packages/tui/test/feed-source-continuity.test.ts",
    "packages/tui/test/feed-system.test.ts",
    "packages/tui/test/helpers/mock-fetch.ts",
    "packages/tui/test/opho-event-body.test.ts",
    "packages/tui/test/opho-refusal-startup-boundaries.test.ts",
    "packages/tui/test/primary-click-dispatch.test.ts",
    "packages/tui/test/startup-connection.test.ts",
    "packages/tui/test/startup.test.ts",
    "packages/tui/test/unread-warning-wait.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_203_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.203 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_81_files = [
    "packages/ui/src/components/SpecsWorkspace.tsx",
    "packages/ui/test/daemon-health-terminal.test.tsx",
    "packages/ui/test/focused-terminal-reconnect.test.tsx",
    "packages/ui/test/setup.ts",
    "packages/ui/test/focused-terminal-initial-text.test.tsx",
    "packages/ui/test/explorer-mobile-zindex-layering.test.tsx",
    "packages/ui/test/feed-card-drill-ac3.test.tsx",
    "packages/ui/test/rig-status-launch-control.test.tsx",
    "packages/ui/test/drawer-primitives.test.tsx",
    "packages/ui/test/focused-terminal-size.test.tsx",
    "packages/ui/test/theme.test.tsx",
    "packages/ui/test/topology-view-mode-tabs-trailing.test.tsx",
    "packages/ui/test/undo-toast.test.tsx",
    "packages/ui/src/components/topology/topology-overlay-context.tsx",
    "packages/ui/test/system-panel-daemon-health.test.tsx",
    "packages/ui/src/components/lab/CardPreviewsLab.tsx",
    "packages/ui/test/activity-feed.test.tsx",
    "packages/ui/test/damaged-row-display.test.tsx",
    "packages/ui/test/error-boundary.test.tsx",
    "packages/ui/test/feed-card-dismiss.test.tsx",
    "packages/ui/test/mh2-host-level.test.tsx",
    "packages/ui/test/nested-interactive.test.tsx",
    "packages/ui/test/of146-unreadable-display.test.tsx",
    "packages/ui/test/package-detail.test.tsx",
    "packages/ui/test/preview-pane.test.tsx",
    "packages/ui/test/rig-graph.test.tsx",
    "packages/ui/test/storytelling-cards.test.tsx",
    "packages/ui/test/workflow-render-parity.test.tsx",
    "packages/ui/src/components/AppShell.tsx",
    "packages/ui/src/components/Explorer.tsx",
  ];
  for (const relPath of slice_workspaces_oi4t_23_81_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.81 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_202_files = [
    "packages/ui/src/components/review/SliceReviewTab.tsx",
    "packages/ui/test/absent-values.test.tsx",
    "packages/ui/test/bootstrap-wizard.test.tsx",
    "packages/ui/test/dashboard-fidelity.test.tsx",
    "packages/ui/test/drawer-landmarks.test.tsx",
    "packages/ui/test/flagship-review-polish.test.tsx",
    "packages/ui/test/helpers/mock-fetch.ts",
    "packages/ui/test/import-flow.test.tsx",
    "packages/ui/test/p5-slice-scope.test.tsx",
    "packages/ui/test/package-list.test.tsx",
    "packages/ui/test/query-hooks.test.tsx",
    "packages/ui/test/review-approve-scope-path.test.tsx",
    "packages/ui/test/review-intent-markdown.test.tsx",
    "packages/ui/test/review-needs-you-slice-ref.test.tsx",
    "packages/ui/test/snapshot-panel.test.tsx",
    "packages/ui/test/storytelling-mark-complete.test.tsx",
    "packages/ui/test/vellum-card.test.tsx",
  ];
  for (const relPath of slice_workspaces_oi4t_23_202_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.202 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_73_files = [
    "packages/daemon/src/terminal/TerminalSessionBroker.ts",
    "packages/daemon/src/adapters/pi-openrouter-charge.ts",
    "packages/daemon/src/adapters/remote-daemon-http.ts",
    "packages/daemon/src/domain/gateway/slack/slack-subsystem.ts",
    "packages/daemon/src/adapters/hc-capture.ts",
    "packages/daemon/src/adapters/hc-lifecycle.ts",
    "packages/daemon/src/adapters/pi-runner.ts",
    "packages/daemon/src/adapters/tmux.ts",
    "packages/daemon/src/adapters/verified-credential-fetch.ts",
    "packages/daemon/src/domain/gateway/slack/socket-inbound.ts",
    "packages/daemon/src/domain/managed-blocks.ts",
    "packages/daemon/src/domain/proof/source-watch.ts",
    "packages/daemon/src/domain/rig-teardown.ts",
    "packages/daemon/src/routes/views.ts",
    "packages/daemon/src/adapters/claude-code-adapter.ts",
    "packages/daemon/src/adapters/codex-runtime-adapter.ts",
    "packages/daemon/src/adapters/hc-attach.ts",
    "packages/daemon/src/adapters/hc-input.ts",
    "packages/daemon/src/adapters/hc-seat.ts",
    "packages/daemon/src/adapters/healthz-response-body.ts",
    "packages/daemon/src/adapters/slack-http-transport.ts",
    "packages/daemon/src/domain/gateway/gateway-subsystem.ts",
    "packages/daemon/src/domain/gateway/slack/slack-delivery.ts",
    "packages/daemon/src/domain/gateway/slack/thread-routing.ts",
    "packages/daemon/src/domain/occupant-invalidator.ts",
    "packages/daemon/src/domain/plugin-vendor-service.ts",
    "packages/daemon/src/domain/queue-wake-ladder.ts",
    "packages/daemon/src/domain/request-phase-observer.ts",
    "packages/daemon/src/domain/restore-held-seat-notice.ts",
    "packages/daemon/src/domain/workflow/workflow-boot-sweep.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_73_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.73 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_185_files = [
    "packages/daemon/src/domain/workflow/workflow-exception-escalation.ts",
    "packages/daemon/src/routes/chat.ts",
    "packages/daemon/src/routes/events.ts",
    "packages/daemon/src/routes/mission-control.ts",
    "packages/daemon/src/routes/projects.ts",
    "packages/daemon/src/routes/queue.ts",
    "packages/daemon/src/routes/stream.ts",
    "packages/daemon/src/routes/watchdog.ts",
    "packages/daemon/src/routes/workflow.ts",
    "packages/daemon/src/startup.ts",
    "packages/daemon/src/terminal/HcStreamSession.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_185_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.185 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_74_files = [
    "packages/daemon/test/successor-session-launcher.test.ts",
    "packages/daemon/test/codex-runtime-adapter.test.ts",
    "packages/daemon/test/hc-attach.test.ts",
    "packages/daemon/test/codex-seat-home.test.ts",
    "packages/daemon/test/gateway-persistence-ports.test.ts",
    "packages/daemon/test/startup-orchestrator.test.ts",
    "packages/daemon/test/claude-runtime-adapter.test.ts",
    "packages/daemon/test/permission-policy-lifecycle.test.ts",
    "packages/daemon/test/restore-orchestrator.test.ts",
    "packages/daemon/test/session-source-fork.test.ts",
    "packages/daemon/test/claude-full-restore.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_74_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.74 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_75_files = [
    "packages/daemon/test/siv6-5-dead-start-and-resume-hooks.test.ts",
    "packages/daemon/test/hc-input.real.test.ts",
    "packages/daemon/test/eval-rig-session.test.ts",
    "packages/daemon/test/pi-transport-recovery.test.ts",
    "packages/daemon/test/slow-op-recorder.test.ts",
    "packages/daemon/test/tmux-adapter.test.ts",
    "packages/daemon/test/daemon-shutdown.test.ts",
    "packages/daemon/test/domain-connection-identity-census.test.ts",
    "packages/daemon/test/occupant-invalidator.test.ts",
    "packages/daemon/test/pi-openrouter-charge.test.ts",
    "packages/daemon/test/pi-usage-cost.test.ts",
    "packages/daemon/test/seat-restart-in-place.test.ts",
    "packages/daemon/test/watchdog-auto-registration.test.ts",
    "packages/daemon/test/claude-resume.test.ts",
    "packages/daemon/test/codex-seat-gate-restart.test.ts",
    "packages/daemon/test/codex-socket-hop.test.ts",
    "packages/daemon/test/scenario-tui.test.ts",
    "packages/daemon/test/seat-delivery-guard.test.ts",
    "packages/daemon/test/slack-socket-inbound.test.ts",
    "packages/daemon/test/claude-resume-rotation-recovery.test.ts",
    "packages/daemon/test/hc-delivery.real.test.ts",
    "packages/daemon/test/package-catalog-connection-census.test.ts",
    "packages/daemon/test/rig-add-culture-guard.test.ts",
    "packages/daemon/test/slack-inbound-files.test.ts",
    "packages/daemon/test/ask-in-modal-guard.test.ts",
    "packages/daemon/test/claude-hc-paint.test.ts",
    "packages/daemon/test/claude-resume-rotation-replacement.test.ts",
    "packages/daemon/test/claude-rig-body-guard-launch.test.ts",
    "packages/daemon/test/hc-core-pin-calls.test.ts",
    "packages/daemon/test/pi-runtime-adapter.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_75_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.75 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_186_files = [
    "packages/daemon/test/worktree-sweep-weaq.test.ts",
    "packages/daemon/test/claude-resume-rotation-restore.test.ts",
    "packages/daemon/test/codex-daemon-optout.test.ts",
    "packages/daemon/test/hc-connect-core.real.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_186_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.186 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_76_files = [
    "packages/daemon/test/non-interruptive.test.ts",
    "packages/daemon/test/occupant-shadow-integration.test.ts",
    "packages/daemon/test/of105-usage-posters.test.ts",
    "packages/daemon/test/pi-model-overrides-spec.test.ts",
    "packages/daemon/test/pi-operator-login-spec.test.ts",
    "packages/daemon/test/proof-source-watcher-evidence.test.ts",
    "packages/daemon/test/seat-launch-environment-regression.test.ts",
    "packages/daemon/test/typed-line-charset.test.ts",
    "packages/daemon/test/typed-lines-widget-safe.test.ts",
    "packages/daemon/test/background-held-seat-notice.test.ts",
    "packages/daemon/test/claude-auto-startup.test.ts",
    "packages/daemon/test/claude-code-mode-launch.test.ts",
    "packages/daemon/test/codex-hc-launch-guards.test.ts",
    "packages/daemon/test/codex-mcp-servers-launch.test.ts",
    "packages/daemon/test/crash-cart-detect.test.ts",
    "packages/daemon/test/effort-lifecycle-e2e.test.ts",
    "packages/daemon/test/hc-held-sends.test.ts",
    "packages/daemon/test/ktio-domain-http-boundary-census.test.ts",
    "packages/daemon/test/process-table-unavailable-verdicts.test.ts",
    "packages/daemon/test/remote-control-lifecycle-census.test.ts",
    "packages/daemon/test/seat-handover-service.test.ts",
    "packages/daemon/test/seat-mcp-switch.test.ts",
    "packages/daemon/test/slack-channel-recovery.test.ts",
    "packages/daemon/test/slack-post-rate-limit.test.ts",
    "packages/daemon/test/claude-compaction-enforcer.test.ts",
    "packages/daemon/test/claude-native-wiring.test.ts",
    "packages/daemon/test/claude-remote-control-launch.test.ts",
    "packages/daemon/test/codex-git-add-dirs.test.ts",
    "packages/daemon/test/codex-legacy-yolo-profile.test.ts",
    "packages/daemon/test/codex-network-default.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_76_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.76 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_187_files = [
    "packages/daemon/test/d3a7-schema-version-reporting.test.ts",
    "packages/daemon/test/delivery-rules-engine.test.ts",
    "packages/daemon/test/hc-client.test.ts",
    "packages/daemon/test/hc-host.real.test.ts",
    "packages/daemon/test/hc-input.test.ts",
    "packages/daemon/test/of90-runner-usage-chunks.test.ts",
    "packages/daemon/test/pi-activity-generation.test.ts",
    "packages/daemon/test/pi-session-identity-generation.test.ts",
    "packages/daemon/test/resume-identity-launch.test.ts",
    "packages/daemon/test/s01-p2-capture-observer.test.ts",
    "packages/daemon/test/same-connection-guards-census.test.ts",
    "packages/daemon/test/scenario-pipeline.test.ts",
    "packages/daemon/test/seat-launch-environment.test.ts",
    "packages/daemon/test/seat-restart-in-place-native.test.ts",
    "packages/daemon/test/seat-restart-in-place-route.test.ts",
    "packages/daemon/test/simulator-lifecycle.test.ts",
    "packages/daemon/test/tmux-argv-legacy-equivalence.test.ts",
    "packages/daemon/test/w1-damaged-safety-2.test.ts",
    "packages/daemon/test/xzle-urgent-past-attempted-head.test.ts",
    "packages/daemon/test/yolo-mode.test.ts",
    "packages/daemon/test/activity-hook-rip-proof.test.ts",
    "packages/daemon/test/adapter-plugin-projection.test.ts",
    "packages/daemon/test/attention-aggregate-route.test.ts",
    "packages/daemon/test/claude-bootstrap-config-home.test.ts",
    "packages/daemon/test/claude-config-dir.test.ts",
    "packages/daemon/test/claude-interactive-launch.test.ts",
    "packages/daemon/test/claude-launch-identity-contract.test.ts",
    "packages/daemon/test/claude-lsp-wrapper.test.ts",
    "packages/daemon/test/claude-managed-block-destination.test.ts",
    "packages/daemon/test/codex-activity-hooks.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_187_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.187 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_188_files = [
    "packages/daemon/test/codex-socket-launch-adapter.test.ts",
    "packages/daemon/test/codex-update-input.test.ts",
    "packages/daemon/test/control-plane-census.test.ts",
    "packages/daemon/test/digest-memberships.test.ts",
    "packages/daemon/test/eval-paired-live-arm.test.ts",
    "packages/daemon/test/events-route.test.ts",
    "packages/daemon/test/generated-file-hygiene.test.ts",
    "packages/daemon/test/hc-viewer.test.ts",
    "packages/daemon/test/index.test.ts",
    "packages/daemon/test/lifecycle-scenario-matrix.test.ts",
    "packages/daemon/test/of117-unreadable-readers.test.ts",
    "packages/daemon/test/orphan-reaper.test.ts",
    "packages/daemon/test/agent-starter-adapter-codex.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_188_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.188 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_77_files = [
    "packages/daemon/test/periodic-snapshot-target-contract.test.ts",
    "packages/daemon/test/pi-env-passthrough.test.ts",
    "packages/daemon/test/plugin-discovery-service.test.ts",
    "packages/daemon/test/plugin-manifest-detection.test.ts",
    "packages/daemon/test/plugin-vendor-tree-swap.test.ts",
    "packages/daemon/test/process-table-unavailable-consumers.test.ts",
    "packages/daemon/test/prompt-blocked-alert.test.ts",
    "packages/daemon/test/proof-judgments.test.ts",
    "packages/daemon/test/proof-project-scope.test.ts",
    "packages/daemon/test/proof-source-boundary.test.ts",
    "packages/daemon/test/queue-stuck-sweep.test.ts",
    "packages/daemon/test/queue-wake-ladder.test.ts",
    "packages/daemon/test/refresh-probe-cleanup.test.ts",
    "packages/daemon/test/s03-bound-launch.test.ts",
    "packages/daemon/test/s03-native-permissions.test.ts",
    "packages/daemon/test/scenario-up-fails.test.ts",
    "packages/daemon/test/seat-fresh-launch.test.ts",
    "packages/daemon/test/seat-hops.test.ts",
    "packages/daemon/test/slack-socket-liveness.test.ts",
    "packages/daemon/test/slack-subsystem-cutover.test.ts",
    "packages/daemon/test/startup.test.ts",
    "packages/daemon/test/terminal-session-broker.test.ts",
    "packages/daemon/test/terminal-ws-route.test.ts",
    "packages/daemon/test/transcript-capture-target-contract.test.ts",
    "packages/daemon/test/urgent-steer-queue-mn5k.test.ts",
    "packages/daemon/test/walk-consumption-primitives.test.ts",
    "packages/daemon/test/workflow-instances-port.test.ts",
    "packages/daemon/test/worktree-sweep-dl9r.test.ts",
    "packages/daemon/test/worktree-sweep-ggqr.test.ts",
    "packages/daemon/test/3gvk-mixed-queue-times.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_77_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.77 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_189_files = [
    "packages/daemon/test/a5-retained-interact.test.ts",
    "packages/daemon/test/a5-system-sender-controls.test.ts",
    "packages/daemon/test/agent-image-fork-count-gate.test.ts",
    "packages/daemon/test/agent-starter-adapter-claude.test.ts",
    "packages/daemon/test/agnostic-rip-out.test.ts",
    "packages/daemon/test/bundle-preconditions.test.ts",
    "packages/daemon/test/claude-activity-hook-delivery.test.ts",
    "packages/daemon/test/claude-adapter-record-projection.test.ts",
    "packages/daemon/test/code-mode-question-outlives-turn.test.ts",
    "packages/daemon/test/code-mode-relay-process.test.ts",
    "packages/daemon/test/codex-limit-banner.test.ts",
    "packages/daemon/test/codex-paste-hop.test.ts",
    "packages/daemon/test/codex-resume.test.ts",
    "packages/daemon/test/codex-seat-home-temp-swap.test.ts",
    "packages/daemon/test/codex-team-workspace.test.ts",
    "packages/daemon/test/daemon-cwd-anchor.test.ts",
    "packages/daemon/test/f019-seat-writer-ownership-census.test.ts",
    "packages/daemon/test/file-reads-in-domain-words.test.ts",
    "packages/daemon/test/finite-telemetry-app.test.ts",
    "packages/daemon/test/handover-park-wake-continuity.test.ts",
    "packages/daemon/test/hc-core-refusal-health.real.test.ts",
    "packages/daemon/test/hc-core-refusal-health.test.ts",
    "packages/daemon/test/hc-core-systemd-scope.test.ts",
    "packages/daemon/test/hc-held-sends.real.test.ts",
    "packages/daemon/test/hc-input-admission.test.ts",
    "packages/daemon/test/hc-placement-names.test.ts",
    "packages/daemon/test/hc-unconfirmed-send.real.test.ts",
    "packages/daemon/test/hc-viewer.real.test.ts",
    "packages/daemon/test/held-wake-escalation.test.ts",
    "packages/daemon/test/kernel-boot-tracker.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_189_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.189 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_190_files = [
    "packages/daemon/test/kernel-boot.test.ts",
    "packages/daemon/test/lwpv-lock-pruning.test.ts",
    "packages/daemon/test/native-executable-timeout-verdict.test.ts",
    "packages/daemon/test/of278-question-hooks.test.ts",
    "packages/daemon/test/of278-question-own-end.test.ts",
    "packages/daemon/test/packages-routes.test.ts",
    "packages/daemon/test/pi-retained-launch.test.ts",
    "packages/daemon/test/pocg27-slice1-time-values.test.ts",
    "packages/daemon/test/pocg28-project-read-and-source-watch-boundary.test.ts",
    "packages/daemon/test/pod-rigspec-instantiator.test.ts",
    "packages/daemon/test/process-table-large-output.test.ts",
    "packages/daemon/test/prompt-clear-continuation.test.ts",
    "packages/daemon/test/ps-summary-stall-red.test.ts",
    "packages/daemon/test/queue-claim-blocker.test.ts",
    "packages/daemon/test/queue-decisions-read-instant.test.ts",
    "packages/daemon/test/queue-reopened-handoff-custody.test.ts",
    "packages/daemon/test/queue-transactional-closure.test.ts",
    "packages/daemon/test/queue-update-metadata-reject.test.ts",
    "packages/daemon/test/remote-daemon-http.test.ts",
    "packages/daemon/test/request-diagnostic-recorder.test.ts",
    "packages/daemon/test/restore-claude-activity.test.ts",
    "packages/daemon/test/rig-teardown-boundary.test.ts",
    "packages/daemon/test/rig-topology-facts-contract-census.test.ts",
    "packages/daemon/test/runner-terminal-ended.test.ts",
    "packages/daemon/test/runtime-seat-decisions.test.ts",
    "packages/daemon/test/scenario-determinism.test.ts",
    "packages/daemon/test/scenario-tui-action.test.ts",
    "packages/daemon/test/scenario-tui-view-freshness.test.ts",
    "packages/daemon/test/seat-credential-refusal.test.ts",
    "packages/daemon/test/seat-delivery-guard-correction.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_190_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.190 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_191_files = [
    "packages/daemon/test/seat-env-parent-session.integration.test.ts",
    "packages/daemon/test/seat-handover-model-fidelity-e2e.test.ts",
    "packages/daemon/test/seat-lifecycle-set-model-resume-e2e.test.ts",
    "packages/daemon/test/seat-start-consent.test.ts",
    "packages/daemon/test/send-runtime-not-running.test.ts",
    "packages/daemon/test/server.test.ts",
    "packages/daemon/test/sessions-routes.test.ts",
    "packages/daemon/test/shared-docs-follows-openrig-home-census.test.ts",
    "packages/daemon/test/slack-channel-map-wire.test.ts",
    "packages/daemon/test/slack-echo-registration.test.ts",
    "packages/daemon/test/slack-file-download.test.ts",
    "packages/daemon/test/slack-inbound-channel-identity.test.ts",
    "packages/daemon/test/slack-inbound-thread-broadcast.test.ts",
    "packages/daemon/test/slack-reactions.test.ts",
    "packages/daemon/test/slack-recovery-status.test.ts",
    "packages/daemon/test/slack-reply-to-thread.test.ts",
    "packages/daemon/test/slack-structured-questions.test.ts",
    "packages/daemon/test/slack-upload-title.test.ts",
    "packages/daemon/test/sqlite-self-host-identity-records.test.ts",
    "packages/daemon/test/startup-wiring-pins.test.ts",
    "packages/daemon/test/stub-launch-failure.test.ts",
    "packages/daemon/test/stub-preseed.test.ts",
    "packages/daemon/test/stub-runtime-adapter.test.ts",
    "packages/daemon/test/terminal-ws-hc.test.ts",
    "packages/daemon/test/transcript-batched-capture.test.ts",
    "packages/daemon/test/uz3u-source-regressions.test.ts",
    "packages/daemon/test/views-routes.test.ts",
    "packages/daemon/test/wcwk-question-wait-shutdown.test.ts",
    "packages/daemon/test/zylv-native-fallback-node.test.ts",
    "packages/daemon/test/agy-runtime-adapter.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_191_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.191 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_192_files = [
    "packages/daemon/test/bootstrap-orchestrator.test.ts",
    "packages/daemon/test/browser-boundary-listener.test.ts",
    "packages/daemon/test/browser-boundary.test.ts",
    "packages/daemon/test/bundle-create-culture-guard.test.ts",
    "packages/daemon/test/claude-conversation-rotation.test.ts",
    "packages/daemon/test/claude-native-inbox.test.ts",
    "packages/daemon/test/claude-resume-rotation-process-binding.test.ts",
    "packages/daemon/test/claude-state-write.test.ts",
    "packages/daemon/test/codex-config-credential.test.ts",
    "packages/daemon/test/codex-hook-trust.test.ts",
    "packages/daemon/test/codex-hooks-feature-flag.test.ts",
    "packages/daemon/test/codex-profile-preflight.test.ts",
    "packages/daemon/test/codex-resume-final-native.test.ts",
    "packages/daemon/test/codex-shared-config-guard-census.test.ts",
    "packages/daemon/test/compaction-preparation.test.ts",
    "packages/daemon/test/context-pack-routes-shelf.test.ts",
    "packages/daemon/test/context-usage-ports-domain.test.ts",
    "packages/daemon/test/context-usage-sources-contract.test.ts",
    "packages/daemon/test/create-app-transport-outbox-connection.test.ts",
    "packages/daemon/test/credential-rmw-claude-census.test.ts",
    "packages/daemon/test/credential-rmw-codex.test.ts",
    "packages/daemon/test/culture-block-dedup.test.ts",
    "packages/daemon/test/daemon-entrypoint-hermetic-env.test.ts",
    "packages/daemon/test/eval-claude-home.test.ts",
    "packages/daemon/test/eval-rig-runner.test.ts",
    "packages/daemon/test/event-bus.test.ts",
    "packages/daemon/test/f286-git-hook-override-launch-census.test.ts",
    "packages/daemon/test/fixtures/fixture-dir-guard-kill-worker.mts",
    "packages/daemon/test/fixtures/hermetic-scaffold-orphan-child.ts",
    "packages/daemon/test/fixtures/private-core-owner-kill-worker.mts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_192_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.192 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_193_files = [
    "packages/daemon/test/fixtures/reaper-tree-kill-child.ts",
    "packages/daemon/test/fixtures/runtime-probe-cwd.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_193_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.193 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_78_files = [
    "packages/daemon/test/fixtures/scenario-daemon-orphan-child.ts",
    "packages/daemon/test/gateway-destination-routing.test.ts",
    "packages/daemon/test/gateway-process.test.ts",
    "packages/daemon/test/gateway-subsystem-wire.test.ts",
    "packages/daemon/test/generated-file-hygiene-no-info.test.ts",
    "packages/daemon/test/genz-activity-read-purity.test.ts",
    "packages/daemon/test/guarded-reader-callers.test.ts",
    "packages/daemon/test/hc-lifecycle.test.ts",
    "packages/daemon/test/hc-placement.test.ts",
    "packages/daemon/test/hc-seat-delivery-guard.test.ts",
    "packages/daemon/test/hc-untested-version-health.test.ts",
    "packages/daemon/test/helpers/eval-paired-live-arm.ts",
    "packages/daemon/test/helpers/eval-rig-session.ts",
    "packages/daemon/test/helpers/hc-scratch.ts",
    "packages/daemon/test/helpers/hermetic-env.ts",
    "packages/daemon/test/helpers/pane-fuzz-program.mts",
    "packages/daemon/test/helpers/scenario-pipeline.ts",
    "packages/daemon/test/helpers/source-watch-child.ts",
    "packages/daemon/test/hermetic-tmux.test.ts",
    "packages/daemon/test/hkrk-wake-submit-failed.test.ts",
    "packages/daemon/test/install-engine-port.test.ts",
    "packages/daemon/test/json-body-error.test.ts",
    "packages/daemon/test/kernel-role-orientation.test.ts",
    "packages/daemon/test/launch-failure-classification.test.ts",
    "packages/daemon/test/launch-line-startup-read.real.test.ts",
    "packages/daemon/test/ldf4-no-silent-wake-replacement.test.ts",
    "packages/daemon/test/managed-blocks-literal-text.test.ts",
    "packages/daemon/test/managed-blocks-strip-census.test.ts",
    "packages/daemon/test/mission-control-remote-action.test.ts",
    "packages/daemon/test/model-divergence-monitor.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_78_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.78 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_194_files = [
    "packages/daemon/test/native-claude-delivery.test.ts",
    "packages/daemon/test/of22-review-leftovers.test.ts",
    "packages/daemon/test/of278-question-surfaces.test.ts",
    "packages/daemon/test/openrig-compat.test.ts",
    "packages/daemon/test/parked-owner-consumer.test.ts",
    "packages/daemon/test/permission-request-every-tool.test.ts",
    "packages/daemon/test/pi-runner-path-native.test.ts",
    "packages/daemon/test/plugin-vendor-service.test.ts",
    "packages/daemon/test/pocg-37-provider-debt.test.ts",
    "packages/daemon/test/pocg15-stored-event-created-at.test.ts",
    "packages/daemon/test/pod-bundle-assembler.test.ts",
    "packages/daemon/test/prompt-answer-delivery.test.ts",
    "packages/daemon/test/proof-source-root.test.ts",
    "packages/daemon/test/queue-cross-host-create.test.ts",
    "packages/daemon/test/queue-grace-reads-instant.test.ts",
    "packages/daemon/test/queue-legacy-handoff-custody.test.ts",
    "packages/daemon/test/queue-recovery-index.test.ts",
    "packages/daemon/test/queue-repository.test.ts",
    "packages/daemon/test/queue-write-reconciliation.test.ts",
    "packages/daemon/test/remote-up-leaf.test.ts",
    "packages/daemon/test/request-phase-http.test.ts",
    "packages/daemon/test/requirements-probe.test.ts",
    "packages/daemon/test/resume-unproven-of162.test.ts",
    "packages/daemon/test/rig-add-culture.test.ts",
    "packages/daemon/test/rigspec-local-validation.test.ts",
    "packages/daemon/test/runtime-probe-bound.test.ts",
    "packages/daemon/test/s4jl-private-daemon-destroy.test.ts",
    "packages/daemon/test/scenario-daemon-herdr-app.integration.test.ts",
    "packages/daemon/test/scenario-daemon.integration.test.ts",
    "packages/daemon/test/scenario-expect.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_194_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.194 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_195_files = [
    "packages/daemon/test/scenario-one-view-state-library.test.ts",
    "packages/daemon/test/scenario-surfaces.test.ts",
    "packages/daemon/test/seat-credential-links-fix.test.ts",
    "packages/daemon/test/seat-credentials.test.ts",
    "packages/daemon/test/seat-git-editor-env.test.ts",
    "packages/daemon/test/seat-handover-pump.test.ts",
    "packages/daemon/test/seat-handover-sources-e2e.test.ts",
    "packages/daemon/test/seat-handover-sources.test.ts",
    "packages/daemon/test/seat-message-compaction-restart.test.ts",
    "packages/daemon/test/seat-names-in-domain-words.test.ts",
    "packages/daemon/test/seat-session-row-writes.test.ts",
    "packages/daemon/test/session-registry.test.ts",
    "packages/daemon/test/session-source-rebuild.test.ts",
    "packages/daemon/test/session-transport-stage-timing.test.ts",
    "packages/daemon/test/slack-attribution.test.ts",
    "packages/daemon/test/slack-config.test.ts",
    "packages/daemon/test/slack-durability.test.ts",
    "packages/daemon/test/slack-images.test.ts",
    "packages/daemon/test/slack-inbound-gate.test.ts",
    "packages/daemon/test/slack-long-human-ask.test.ts",
    "packages/daemon/test/slack-mention-injection.test.ts",
    "packages/daemon/test/slack-thread-map-ports.test.ts",
    "packages/daemon/test/slack-thread-return.test.ts",
    "packages/daemon/test/slack-thread-routing.test.ts",
    "packages/daemon/test/slow-op-recorder-shutdown.test.ts",
    "packages/daemon/test/snapshot-repository.test.ts",
    "packages/daemon/test/spec-library-service.test.ts",
    "packages/daemon/test/startup-pump.test.ts",
    "packages/daemon/test/startup-route.test.ts",
    "packages/daemon/test/terminal-pipe-utf8.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_195_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.195 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_196_files = [
    "packages/daemon/test/test-daemon-loopback-census.test.ts",
    "packages/daemon/test/tmux-launch-secret-channel.test.ts",
    "packages/daemon/test/tmux-poll-load.test.ts",
    "packages/daemon/test/tmux-session-env-native.test.ts",
    "packages/daemon/test/topology-defaults-door.e2e.test.ts",
    "packages/daemon/test/vendored-file-guard.test.ts",
    "packages/daemon/test/vyp3-boot-sweep.test.ts",
    "packages/daemon/test/waiting-backstop.test.ts",
    "packages/daemon/test/wake-ladder-refusal-instant-hxz2.test.ts",
    "packages/daemon/test/wake-outcome-typed.test.ts",
    "packages/daemon/test/workflow-deadline.test.ts",
    "packages/daemon/test/zylv-codex-socket-race.test.ts",
    "packages/daemon/test/zylv-socket-guard-races.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_196_files) {
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.196 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
  }
  for (const rel of NO_EMPTY_FUNCTION_FILES) {
    const cfg = await eslint.calculateConfigForFile(join(ROOT, rel));
    assert.equal(severity(cfg.rules[ruleName]), 2, `${ruleName} must be enabled at error on ${rel}`);
  }
  const probeFile = join(ROOT, NO_EMPTY_FUNCTION_FILES[0]);
  const original = readFileSync(probeFile, "utf8");
  const [result] = await eslint.lintText(
    `${original}\nexport function oi4tEmptyFnProbe(): void {}\n`,
    { filePath: probeFile },
  );
  assert.ok(
    result.messages.some((m) => m.ruleId === ruleName),
    `${ruleName} control must fire on an empty function body`,
  );
});

test("oi4t.23.93+: no-meaningless-void-operator is enabled at error on cohort files, off on JS, and detects a violation", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const ruleName = "@typescript-eslint/no-meaningless-void-operator";
  const javascript = await eslint.calculateConfigForFile(join(ROOT, "scripts/lint-eslint.mjs"));
  assert.ok(javascript.rules[ruleName] === undefined || OFF.has(severity(javascript.rules[ruleName])), `${ruleName} must stay off JavaScript`);
  assert.ok(NO_MEANINGLESS_VOID_OPERATOR_FILES.length >= 111);
  const slice_workspaces_oi4t_23_93_files = [
    "packages/cli/src/daemon-lifecycle.ts",
    "packages/cli/src/host-registry.ts",
    "packages/cli/test/bootstrap-http-errors.test.ts",
    "packages/cli/test/client-body-timeout.test.ts",
    "packages/cli/test/context-work-install.test.ts",
    "packages/cli/test/create-grow.test.ts",
    "packages/cli/test/http-fetch.test.ts",
    "packages/cli/test/remote-http-ops.test.ts",
    "packages/daemon/src/adapters/hc-adapter.ts",
    "packages/daemon/src/adapters/hc-viewer.ts",
    "packages/daemon/src/adapters/pi-runner.ts",
    "packages/daemon/src/adapters/terminal-adapter.ts",
    "packages/daemon/src/domain/claude-compaction-enforcer.ts",
    "packages/daemon/src/domain/continuity-policy-materializer.ts",
    "packages/daemon/src/domain/edg/edg-guards.ts",
    "packages/daemon/src/domain/edg/edg-run.ts",
    "packages/daemon/src/domain/restore-orchestrator.ts",
    "packages/daemon/test/codex-daemon-optout.test.ts",
    "packages/daemon/test/codex-resume.test.ts",
    "packages/daemon/test/helpers/edg-fakes.ts",
    "packages/daemon/test/helpers/usage-hosts-harness.ts",
    "packages/daemon/test/plugin-discovery-openrig-home-wiring.test.ts",
    "packages/daemon/test/queue-delivered-update-port.test.ts",
    "packages/daemon/test/resolve-guard-target.test.ts",
    "packages/daemon/test/rig-mode-store.test.ts",
    "packages/daemon/test/seat-apply-spec.test.ts",
    "packages/daemon/test/workflow-route.test.ts",
    "packages/daemon/test/z4-createapp-session-registry.test.ts",
    "packages/tui/src/render.ts",
    "packages/ui/src/components/LiveNodeDetails.tsx",
  ];
  for (const relPath of slice_workspaces_oi4t_23_93_files) {
    assert.ok(NO_MEANINGLESS_VOID_OPERATOR_FILES.includes(relPath), `workspaces-oi4t.23.93 file missing from NO_MEANINGLESS_VOID_OPERATOR_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_222_files = [
    "packages/cli/test/import-running-name-render.test.ts",
    "packages/cli/test/provider-usage-across-hosts.test.ts",
    "packages/cli/test/send.test.ts",
    "packages/daemon/src/adapters/hc-capture.ts",
    "packages/daemon/src/adapters/sqlite-classifier-leases.ts",
    "packages/daemon/src/adapters/sqlite-project-classifications.ts",
    "packages/daemon/src/adapters/stub-runtime-adapter.ts",
    "packages/daemon/src/adapters/tmux.ts",
    "packages/daemon/src/domain/codex-thread-id.ts",
    "packages/daemon/src/domain/event-bus.ts",
    "packages/daemon/src/domain/gateway/operator-delivery-engine.ts",
    "packages/daemon/src/domain/gateway/slack/config.ts",
    "packages/daemon/src/domain/health/health-passive-ceremony.ts",
    "packages/daemon/src/domain/queue-wake-ladder.ts",
    "packages/daemon/src/domain/rigspec-codec.ts",
    "packages/daemon/src/domain/workflow/workflow-projector.ts",
    "packages/daemon/src/startup.ts",
    "packages/daemon/test/a3-createapp-handle-siblings.test.ts",
    "packages/daemon/test/claude-compaction-enforcer.test.ts",
    "packages/daemon/test/codex-update-input.test.ts",
    "packages/daemon/test/failed-launch-token-shadow.test.ts",
    "packages/daemon/test/hc-delivery-outbox.test.ts",
    "packages/daemon/test/kernel-role-orientation.test.ts",
    "packages/daemon/test/parked-query.test.ts",
    "packages/daemon/test/permission-policy-bootstrap-provenance.test.ts",
    "packages/daemon/test/permission-policy-lifecycle.test.ts",
    "packages/daemon/test/process-census.test.ts",
    "packages/daemon/test/provider-usage-across-hosts.test.ts",
    "packages/daemon/test/queue-whoami-recent-port.test.ts",
    "packages/daemon/test/relaunch-checks.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_222_files) {
    assert.ok(NO_MEANINGLESS_VOID_OPERATOR_FILES.includes(relPath), `workspaces-oi4t.23.222 file missing from NO_MEANINGLESS_VOID_OPERATOR_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_223_files = [
    "packages/daemon/test/restore-check-own-row-agreement.test.ts",
    "packages/daemon/test/restore-honesty-d1-consumers.test.ts",
    "packages/daemon/test/rig-mode-validator.test.ts",
    "packages/daemon/test/runner-pane-frame.test.ts",
    "packages/daemon/test/seat-fresh-launch-preflight.test.ts",
    "packages/daemon/test/seat-handover-service.test.ts",
    "packages/daemon/test/session-reconciler-resume-capture.test.ts",
    "packages/daemon/test/session-records-bindings.test.ts",
    "packages/daemon/test/simulator-lifecycle.test.ts",
    "packages/daemon/test/stub-runner-liveness-hold.test.ts",
    "packages/daemon/test/user-settings-store.test.ts",
    "packages/daemon/test/workflow-instances-port.test.ts",
    "packages/tui/src/execution/execution-model.ts",
    "packages/tui/src/input.ts",
    "packages/tui/test/navigator-reskin.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_223_files) {
    assert.ok(NO_MEANINGLESS_VOID_OPERATOR_FILES.includes(relPath), `workspaces-oi4t.23.223 file missing from NO_MEANINGLESS_VOID_OPERATOR_FILES: ${relPath}`);
  }
  for (const rel of NO_MEANINGLESS_VOID_OPERATOR_FILES) {
    const cfg = await eslint.calculateConfigForFile(join(ROOT, rel));
    assert.equal(severity(cfg.rules[ruleName]), 2, `${ruleName} must be enabled at error on ${rel}`);
  }
  const probeFile = join(ROOT, NO_MEANINGLESS_VOID_OPERATOR_FILES[0]);
  const original = readFileSync(probeFile, "utf8");
  const [result] = await eslint.lintText(
    `${original}\nfunction oi4tVoidFn(): void {}
export function oi4tMvoProbe(): void { void oi4tVoidFn(); }\n`,
    { filePath: probeFile },
  );
  assert.ok(
    result.messages.some((m) => m.ruleId === ruleName),
    `${ruleName} control must fire on void operator on void-returning call`,
  );
});
test("oi4t.23.94+: no-unnecessary-boolean-literal-compare is enabled at error on cohort files, off on JS, and detects a violation", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const ruleName = "@typescript-eslint/no-unnecessary-boolean-literal-compare";
  const javascript = await eslint.calculateConfigForFile(join(ROOT, "scripts/lint-eslint.mjs"));
  assert.ok(javascript.rules[ruleName] === undefined || OFF.has(severity(javascript.rules[ruleName])), `${ruleName} must stay off JavaScript`);
  assert.ok(NO_UNNECESSARY_BOOLEAN_LITERAL_COMPARE_FILES.length >= 83);
  const slice_workspaces_oi4t_23_94_files = [
    "packages/cli/src/commands/ps.ts",
    "packages/cli/src/commands/seat.ts",
    "packages/cli/src/commands/slack.ts",
    "packages/cli/src/commands/tui.ts",
    "packages/cli/src/front-door.ts",
    "packages/cli/src/lib/queued-listing.ts",
    "packages/cli/src/worktree-seat-inventory.ts",
    "packages/daemon/src/adapters/pi-runner-protocol.ts",
    "packages/daemon/src/adapters/pi-runtime-adapter.ts",
    "packages/daemon/src/adapters/seat-hops.ts",
    "packages/daemon/src/adapters/tmux-option-defaults.ts",
    "packages/daemon/src/domain/policies/parked-owner-consumer.ts",
    "packages/daemon/src/domain/provider/agy/agy-seat-home.ts",
    "packages/daemon/src/domain/provider/provider-seat-accounts.ts",
    "packages/daemon/src/domain/provider/provider-service-impl.ts",
    "packages/daemon/src/domain/rigspec-schema.ts",
    "packages/daemon/src/domain/seat-lifecycle-service.ts",
    "packages/daemon/src/domain/seat-messaging/seen-retention.ts",
    "packages/daemon/test/claude-code-mode-launch.test.ts",
    "packages/daemon/test/codex-network-default-reader.test.ts",
    "packages/daemon/test/gateway-protocol.test.ts",
    "packages/daemon/test/gateway-spawn-e2e.test.ts",
    "packages/daemon/test/h07j-escaping-library-atom-refusal.test.ts",
    "packages/daemon/test/hc-input.test.ts",
    "packages/daemon/test/hc-viewer.test.ts",
    "packages/daemon/test/helpers/eval-paired-runner.ts",
    "packages/daemon/test/restore-check-routes.test.ts",
    "packages/daemon/test/rig-archive.test.ts",
    "packages/daemon/test/spec-library-service.test.ts",
    "packages/daemon/test/terminal-service.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_94_files) {
    assert.ok(NO_UNNECESSARY_BOOLEAN_LITERAL_COMPARE_FILES.includes(relPath), `workspaces-oi4t.23.94 file missing from NO_UNNECESSARY_BOOLEAN_LITERAL_COMPARE_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_224_files = [
    "packages/daemon/test/helpers/eval-paired-cli.ts",
    "packages/daemon/test/helpers/eval-paired-report.ts",
    "packages/daemon/test/provider-service-impl.test.ts",
    "packages/daemon/test/q0ygw-8-code-mode-phase2-part-a.test.ts",
    "packages/daemon/test/reread-skill-reconcile.test.ts",
    "packages/daemon/test/restore-check-service.test.ts",
    "packages/daemon/test/rigspec-routes.test.ts",
    "packages/daemon/test/seat-handover-planner.test.ts",
    "packages/daemon/test/seat-skill-drift.test.ts",
    "packages/daemon/test/session-source-rebuild.test.ts",
    "packages/daemon/test/settings-browser.test.ts",
    "packages/daemon/test/shrink-exited-session.test.ts",
    "packages/tui/test/held-seat.test.ts",
    "packages/tui/test/slack-print-link.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_224_files) {
    assert.ok(NO_UNNECESSARY_BOOLEAN_LITERAL_COMPARE_FILES.includes(relPath), `workspaces-oi4t.23.224 file missing from NO_UNNECESSARY_BOOLEAN_LITERAL_COMPARE_FILES: ${relPath}`);
  }
  for (const rel of NO_UNNECESSARY_BOOLEAN_LITERAL_COMPARE_FILES) {
    const cfg = await eslint.calculateConfigForFile(join(ROOT, rel));
    assert.equal(severity(cfg.rules[ruleName]), 2, `${ruleName} must be enabled at error on ${rel}`);
  }
  const probeFile = join(ROOT, NO_UNNECESSARY_BOOLEAN_LITERAL_COMPARE_FILES[0]);
  const original = readFileSync(probeFile, "utf8");
  const [result] = await eslint.lintText(
    `${original}\nexport function oi4tBoolProbe(flag: boolean): boolean { return flag === true; }\n`,
    { filePath: probeFile },
  );
  assert.ok(
    result.messages.some((m) => m.ruleId === ruleName),
    `${ruleName} control must fire on strict boolean compared to true literal`,
  );
});
test("oi4t.23.92+: dot-notation is strict on src, relaxed on private/protected in test, off on JS, and pins no src file in DOT_NOTATION_TEST_FILES", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const ruleName = "@typescript-eslint/dot-notation";
  const javascript = await eslint.calculateConfigForFile(join(ROOT, "scripts/lint-eslint.mjs"));
  assert.ok(javascript.rules[ruleName] === undefined || OFF.has(severity(javascript.rules[ruleName])), `${ruleName} must stay off JavaScript`);
  assert.ok(DOT_NOTATION_FILES.length >= 25);
  assert.ok(DOT_NOTATION_TEST_FILES.length >= 61);
  const slice_workspaces_oi4t_23_92_src = [
    "packages/daemon/src/domain/bootstrap-orchestrator.ts",
    "packages/daemon/src/domain/seat-startup-source.ts",
    "packages/daemon/src/routes/seat.ts",
    "packages/tui/src/execution/execution-model.ts",
    "packages/ui/src/hooks/useActivityFeed.ts",
  ];
  const slice_workspaces_oi4t_23_92_test = [
    "packages/daemon/test/bundle-routes.test.ts",
    "packages/daemon/test/claude-bootstrap-config-home.test.ts",
    "packages/daemon/test/codex-selected-home.test.ts",
    "packages/daemon/test/codex-thread-id-process-home.test.ts",
    "packages/daemon/test/context-pack-atoms.test.ts",
    "packages/daemon/test/fleet-queue-port.test.ts",
    "packages/daemon/test/host-default-pins.test.ts",
    "packages/daemon/test/queue-repository.test.ts",
    "packages/daemon/test/queue-update-metadata-reject.test.ts",
    "packages/daemon/test/queue-wake-pump.test.ts",
    "packages/daemon/test/quiet-waiting.test.ts",
    "packages/daemon/test/restore-domain-resume.test.ts",
    "packages/daemon/test/restore-orchestrator.test.ts",
    "packages/daemon/test/review-attention-queue-port.test.ts",
    "packages/daemon/test/review-roster-queue-port.test.ts",
    "packages/daemon/test/review-workflow-queue-port.test.ts",
    "packages/daemon/test/rigspec-instantiator.test.ts",
    "packages/daemon/test/running-name-composition.test.ts",
    "packages/daemon/test/seat-delivery-guard.test.ts",
    "packages/daemon/test/waiting-backstop.test.ts",
    "packages/daemon/test/workflow-exception-queue-ports.test.ts",
    "packages/daemon/test/workflow-mission-boundary.test.ts",
    "packages/daemon/test/workflow-route.test.ts",
    "packages/daemon/test/workflow-wait-representation.test.ts",
    "packages/tui/test/execution-view.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_92_src) {
    assert.ok(DOT_NOTATION_FILES.includes(relPath), `workspaces-oi4t.23.92 src file missing from DOT_NOTATION_FILES: ${relPath}`);
  }
  for (const relPath of slice_workspaces_oi4t_23_92_test) {
    assert.ok(DOT_NOTATION_TEST_FILES.includes(relPath), `workspaces-oi4t.23.92 test file missing from DOT_NOTATION_TEST_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_221_src = [
    "packages/cli/src/commands/shrink.ts",
    "packages/daemon/src/routes/rigspec.ts",
    "packages/tui/src/cost/cost-model.ts",
  ];
  const slice_workspaces_oi4t_23_221_test = [
    "packages/cli/test/fixtures/refusal-hint-reference.ts",
    "packages/cli/test/vgjv-stalled-daemon-diagnosis.test.ts",
    "packages/daemon/test/agent-starter-instantiator.test.ts",
    "packages/daemon/test/claude-native-wiring.test.ts",
    "packages/daemon/test/of117-workflow-readers.test.ts",
    "packages/daemon/test/of190-wake-group-order.test.ts",
    "packages/daemon/test/project-boundary-profile.test.ts",
    "packages/daemon/test/queue-delivered-update-port.test.ts",
    "packages/daemon/test/review-settled-queue-port.test.ts",
    "packages/daemon/test/slack-structured-questions.test.ts",
    "packages/daemon/test/startup.test.ts",
    "packages/daemon/test/wake-native-throw-sides.test.ts",
    "packages/daemon/test/workflow-reconciliation.test.ts",
    "packages/daemon/test/z4-damaged-rows-4.test.ts",
    "packages/daemon/test/zylv-committed-wake-node.test.ts",
    "packages/daemon/test/zylv-native-committed-wake.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_221_src) {
    assert.ok(DOT_NOTATION_FILES.includes(relPath), `workspaces-oi4t.23.221 src file missing from DOT_NOTATION_FILES: ${relPath}`);
  }
  for (const relPath of slice_workspaces_oi4t_23_221_test) {
    assert.ok(DOT_NOTATION_TEST_FILES.includes(relPath), `workspaces-oi4t.23.221 test file missing from DOT_NOTATION_TEST_FILES: ${relPath}`);
  }
  const srcSet = new Set(DOT_NOTATION_FILES);
  for (const rel of DOT_NOTATION_FILES) {
    assert.ok(!rel.includes("/test/"), `test file must not land in strict DOT_NOTATION_FILES: ${rel}`);
    const cfg = await eslint.calculateConfigForFile(join(ROOT, rel));
    const entry = cfg.rules[ruleName];
    assert.equal(severity(entry), 2, `${ruleName} must be enabled at error on ${rel}`);
    const opts = Array.isArray(entry) ? entry[1] : undefined;
    assert.ok(!opts?.allowPrivateClassPropertyAccess && !opts?.allowProtectedClassPropertyAccess, `${ruleName} must stay strict on src file ${rel}`);
  }
  for (const rel of DOT_NOTATION_TEST_FILES) {
    assert.ok(rel.includes("/test/") && !rel.includes("/src/"), `src file must never land in relaxed DOT_NOTATION_TEST_FILES: ${rel}`);
    assert.ok(!srcSet.has(rel), `file must not appear in both DOT_NOTATION_FILES and DOT_NOTATION_TEST_FILES: ${rel}`);
    const cfg = await eslint.calculateConfigForFile(join(ROOT, rel));
    const entry = cfg.rules[ruleName];
    assert.equal(severity(entry), 2, `${ruleName} must be enabled at error on ${rel}`);
    const opts = Array.isArray(entry) ? entry[1] : undefined;
    assert.equal(opts?.allowPrivateClassPropertyAccess, true, `${ruleName} must allow private access in test file ${rel}`);
    assert.equal(opts?.allowProtectedClassPropertyAccess, true, `${ruleName} must allow protected access in test file ${rel}`);
  }
  const srcProbeFile = join(ROOT, DOT_NOTATION_FILES[0]);
  const srcOriginal = readFileSync(srcProbeFile, "utf8");
  const [srcPublicRes] = await eslint.lintText(
    `${srcOriginal}\nexport function oi4tDotSrcPub(x: { alpha: number }): number { return x["alpha"]; }\n`,
    { filePath: srcProbeFile },
  );
  assert.ok(srcPublicRes.messages.some((m) => m.ruleId === ruleName), `${ruleName} must fire on public bracket access in src`);
  const [srcPrivateRes] = await eslint.lintText(
    `${srcOriginal}\nclass Oi4tDotPriv { private secret = 1; } export function oi4tDotSrcPriv(c: Oi4tDotPriv): number { return c["secret"]; }\n`,
    { filePath: srcProbeFile },
  );
  assert.ok(srcPrivateRes.messages.some((m) => m.ruleId === ruleName), `${ruleName} must fire on private bracket access in src`);
  const testProbeFile = join(ROOT, DOT_NOTATION_TEST_FILES[0]);
  const testOriginal = readFileSync(testProbeFile, "utf8");
  const [testPublicRes] = await eslint.lintText(
    `${testOriginal}\nexport function oi4tDotTestPub(x: { alpha: number }): number { return x["alpha"]; }\n`,
    { filePath: testProbeFile },
  );
  assert.ok(testPublicRes.messages.some((m) => m.ruleId === ruleName), `${ruleName} must fire on public bracket access in test`);
  const [testPrivateRes] = await eslint.lintText(
    `${testOriginal}\nclass Oi4tDotPrivT { private secret = 1; } export function oi4tDotTestPriv(c: Oi4tDotPrivT): number { return c["secret"]; }\n`,
    { filePath: testProbeFile },
  );
  assert.ok(!testPrivateRes.messages.some((m) => m.ruleId === ruleName), `${ruleName} must allow private bracket access in test`);
});
test("oi4t.23.99+: prefer-nullish-coalescing is enabled at error on cohort files, off on JS, and detects a violation", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const ruleName = "@typescript-eslint/prefer-nullish-coalescing";
  const javascript = await eslint.calculateConfigForFile(join(ROOT, "scripts/lint-eslint.mjs"));
  assert.ok(javascript.rules[ruleName] === undefined || OFF.has(severity(javascript.rules[ruleName])), `${ruleName} must stay off JavaScript`);
  assert.ok(PREFER_NULLISH_COALESCING_FILES.length >= 181);
  const slice_workspaces_oi4t_23_99_files = [
    "packages/cli/src/commands/daemon.ts",
    "packages/cli/src/commands/ps.ts",
    "packages/cli/src/commands/queue.ts",
    "packages/cli/src/commands/send.ts",
    "packages/cli/src/commands/up.ts",
    "packages/cli/src/config-store.ts",
    "packages/cli/src/daemon-lifecycle.ts",
    "packages/daemon/src/adapters/codex-runtime-adapter.ts",
    "packages/daemon/src/adapters/hc-client.ts",
    "packages/daemon/src/adapters/hc-identity.ts",
    "packages/daemon/src/adapters/runner-pane-io.ts",
    "packages/daemon/src/adapters/sqlite-mission-control-audit-search.ts",
    "packages/daemon/src/adapters/sqlite-session-records.ts",
    "packages/daemon/src/adapters/stub-runner.ts",
    "packages/daemon/src/domain/gateway/slack/message.ts",
    "packages/daemon/src/domain/network/bind-plan.ts",
    "packages/daemon/src/domain/seat-effort.ts",
    "packages/daemon/src/domain/seat-handover-service.ts",
    "packages/daemon/src/domain/steering/steering-composer.ts",
    "packages/daemon/src/routes/attention.ts",
    "packages/daemon/src/routes/bundles.ts",
    "packages/daemon/src/routes/mission-control.ts",
    "packages/daemon/src/routes/projects.ts",
    "packages/daemon/src/routes/queue.ts",
    "packages/daemon/src/routes/stream.ts",
    "packages/daemon/src/routes/telemetry.ts",
    "packages/daemon/src/startup.ts",
    "packages/daemon/test/private-instance-account-core.test.ts",
    "packages/daemon/test/refocus-context-ref.test.ts",
    "packages/tui/src/render.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_99_files) {
    assert.ok(PREFER_NULLISH_COALESCING_FILES.includes(relPath), `workspaces-oi4t.23.99 file missing from PREFER_NULLISH_COALESCING_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_232_files = [
    "packages/cli/src/commands/health.ts",
    "packages/cli/src/commands/heartbeat.ts",
    "packages/cli/src/commands/worktree.ts",
    "packages/cli/src/daemon-refusal.ts",
    "packages/cli/src/front-door.ts",
    "packages/daemon/src/adapters/codex-resume.ts",
    "packages/daemon/src/adapters/hc-lifecycle.ts",
    "packages/daemon/src/adapters/hc-viewer.ts",
    "packages/daemon/src/adapters/node-settings-file.ts",
    "packages/daemon/src/domain/agent-images/fork-image-decision.ts",
    "packages/daemon/src/domain/crash/crash-cart-conductor.ts",
    "packages/daemon/src/domain/queue-repository.ts",
    "packages/daemon/src/domain/rig-mode/operating-posture.ts",
    "packages/daemon/src/domain/rig-spec-source-service.ts",
    "packages/daemon/src/domain/rigspec-instantiator.ts",
    "packages/daemon/src/domain/scope/scope-view-projection.ts",
    "packages/daemon/src/domain/seat-handover-planner.ts",
    "packages/daemon/src/domain/seat-lifecycle-service.ts",
    "packages/daemon/src/domain/seat-pending-renewal.ts",
    "packages/daemon/src/domain/seat-startup-source.ts",
    "packages/daemon/src/routes/activity.ts",
    "packages/daemon/src/routes/views.ts",
    "packages/daemon/test/helpers/eval-paired-runner.ts",
    "packages/daemon/test/seat-fresh-reread.test.ts",
    "packages/tui/src/attention/attention-model.ts",
    "packages/tui/src/execution/execution-model.ts",
    "packages/tui/src/hydrate.ts",
    "packages/ui/src/components/markdown/kind-frame.tsx",
    "packages/ui/twin/capture/a11y-scan.ts",
    "packages/ui/twin/capture/twin-capture.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_232_files) {
    assert.ok(PREFER_NULLISH_COALESCING_FILES.includes(relPath), `workspaces-oi4t.23.232 file missing from PREFER_NULLISH_COALESCING_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_233_files = [
    "packages/cli/src/commands/bundle.ts",
    "packages/cli/src/commands/context.ts",
    "packages/cli/src/commands/down.ts",
    "packages/cli/src/commands/graph.ts",
    "packages/cli/src/commands/mcp.ts",
    "packages/cli/src/commands/seat.ts",
    "packages/cli/src/commands/whoami.ts",
    "packages/cli/src/destroy-helpers.ts",
    "packages/cli/src/home-daemon-address.ts",
    "packages/cli/src/sender-identity.ts",
    "packages/cli/test/seat-lifecycle-verbs.test.ts",
    "packages/daemon/src/adapters/claude-code-adapter.ts",
    "packages/daemon/src/adapters/hc-adapter.ts",
    "packages/daemon/src/adapters/hc-host.ts",
    "packages/daemon/src/adapters/linux-proc-cwds.ts",
    "packages/daemon/src/adapters/pi-tui-runner.ts",
    "packages/daemon/src/adapters/skill-catalog-git-reads.ts",
    "packages/daemon/src/adapters/sqlite-chat-messages.ts",
    "packages/daemon/src/adapters/sqlite-outbox-entries.ts",
    "packages/daemon/src/adapters/sqlite-provider-seat-homes.ts",
    "packages/daemon/src/adapters/sqlite-seat-inventory-facts.ts",
    "packages/daemon/src/adapters/sqlite-seat-reader.ts",
    "packages/daemon/src/domain/agent-images/resume-token-discovery.ts",
    "packages/daemon/src/domain/bootstrap-orchestrator.ts",
    "packages/ui/src/components/dashboard/HostConfigCard.tsx",
    "packages/ui/src/components/feed/cards/storytelling-cards.tsx",
    "packages/ui/src/components/for-you/FeedCard.tsx",
    "packages/ui/src/components/terminal/LiveTerminalProvider.tsx",
    "packages/ui/src/components/topology/TerminalPreviewPopover.tsx",
    "packages/ui/src/components/workflow/WorkflowTopologyGraph.tsx",
  ];
  for (const relPath of slice_workspaces_oi4t_23_233_files) {
    assert.ok(PREFER_NULLISH_COALESCING_FILES.includes(relPath), `workspaces-oi4t.23.233 file missing from PREFER_NULLISH_COALESCING_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_234_files = [
    "packages/daemon/src/domain/codex-thread-id.ts",
    "packages/daemon/src/domain/continuity-policy-materializer.ts",
    "packages/daemon/src/domain/execution-view.ts",
    "packages/daemon/src/domain/health/health-checkpoints.ts",
    "packages/daemon/src/domain/health/health-detectors.ts",
    "packages/daemon/src/domain/host-memory-kill.ts",
    "packages/daemon/src/domain/mission-control/mission-control-fleet-cli-capability.ts",
    "packages/daemon/src/domain/profile-resolver.ts",
    "packages/daemon/src/domain/queue-transition-log.ts",
    "packages/daemon/src/domain/queue-wake-ladder.ts",
    "packages/daemon/src/domain/queue/queue-handoff-successor.ts",
    "packages/daemon/src/domain/queue/queue-recovery.ts",
    "packages/daemon/src/domain/rigspec-preflight.ts",
    "packages/daemon/src/domain/seat-activity-service.ts",
    "packages/daemon/src/domain/seat-prefix-footprint.ts",
    "packages/daemon/src/domain/seat-question-policy.ts",
    "packages/daemon/src/domain/seat/seat-lifecycle-decisions.ts",
    "packages/daemon/src/domain/shared-codex-home.ts",
    "packages/daemon/src/domain/skill/skill-catalog.ts",
    "packages/daemon/src/domain/terminal/terminal-service.ts",
    "packages/daemon/src/domain/watchdog-registration.ts",
    "packages/daemon/src/domain/worktree/worktree-process-classification.ts",
    "packages/daemon/src/index.ts",
    "packages/daemon/src/routes/env.ts",
    "packages/daemon/src/routes/graph-snapshot-input.ts",
    "packages/daemon/src/routes/require-sender-identity.ts",
    "packages/daemon/src/terminal/TerminalSessionBroker.ts",
    "packages/daemon/test/claude-activity-hook-delivery.test.ts",
    "packages/daemon/test/hc-adapter.test.ts",
    "packages/daemon/test/helpers/eval-paired-live-arm.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_234_files) {
    assert.ok(PREFER_NULLISH_COALESCING_FILES.includes(relPath), `workspaces-oi4t.23.234 file missing from PREFER_NULLISH_COALESCING_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_235_files = [
    "packages/daemon/test/helpers/fixture-optional-text.ts",
    "packages/daemon/test/helpers/hc-scratch.ts",
    "packages/daemon/test/helpers/restore-fresh-harness.ts",
    "packages/daemon/test/helpers/scoped-delete-census.ts",
    "packages/daemon/test/refocus-work-packet.test.ts",
    "packages/daemon/test/scope-audit-parity-census.test.ts",
    "packages/daemon/test/stream-store-ports.test.ts",
    "packages/daemon/test/tmux-exact-target.test.ts",
    "packages/tui/src/crash-cart/restore-lifecycle.ts",
    "packages/tui/src/main.ts",
    "packages/tui/test/ztzw-relayed-provenance-real.test.ts",
    "packages/ui/src/components/BundleInspector.tsx",
    "packages/ui/src/components/RigEnvPanel.tsx",
    "packages/ui/src/components/SpecsWorkspace.tsx",
    "packages/ui/src/components/graphics/RuntimeMark.tsx",
    "packages/ui/src/components/markdown/MarkdownViewer.tsx",
    "packages/ui/src/components/mission-control/components/CompactStatusRow.tsx",
  ];
  for (const relPath of slice_workspaces_oi4t_23_235_files) {
    assert.ok(PREFER_NULLISH_COALESCING_FILES.includes(relPath), `workspaces-oi4t.23.235 file missing from PREFER_NULLISH_COALESCING_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_100_files = [
    "packages/ui/src/components/project/ArtifactsNavigator.tsx",
    "packages/ui/src/components/slices/tabs/TimelineTab.tsx",
    "packages/ui/src/components/specs/SpecsTreeView.tsx",
    "packages/ui/src/components/topology/HybridTopologyNodes.tsx",
    "packages/ui/src/components/topology/TerminalLauncher.tsx",
    "packages/ui/src/components/ui/vellum-card.tsx",
    "packages/ui/src/lib/topology-activity.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_100_files) {
    assert.ok(PREFER_NULLISH_COALESCING_FILES.includes(relPath), `workspaces-oi4t.23.100 file missing from PREFER_NULLISH_COALESCING_FILES: ${relPath}`);
  }
  for (const rel of PREFER_NULLISH_COALESCING_FILES) {
    const cfg = await eslint.calculateConfigForFile(join(ROOT, rel));
    assert.equal(severity(cfg.rules[ruleName]), 2, `${ruleName} must be enabled at error on ${rel}`);
  }
  const probeFile = join(ROOT, PREFER_NULLISH_COALESCING_FILES[0]);
  const original = readFileSync(probeFile, "utf8");
  const [result] = await eslint.lintText(
    `${original}\nexport function oi4tPncProbe(x: { a: number } | undefined, y: { a: number }): { a: number } { return x || y; }\n`,
    { filePath: probeFile },
  );
  assert.ok(
    result.messages.some((m) => m.ruleId === ruleName),
    `${ruleName} control must fire on logical-or fallback for nullable object`,
  );
});
test("oi4t.23.464: no-unnecessary-type-parameters covers all typed files in openrig/type-aware, stays off JS, and detects a violation", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const ruleName = "@typescript-eslint/no-unnecessary-type-parameters";

  // 1. Structural assertions on TYPED_FILES and openrig/type-aware (must bite on dropped glob, negation, ignores, or partial block).
  const expectedTypedGlobs = [
    "packages/{daemon,cli,ui,tui}/src/**/*.{ts,tsx,mts,cts}",
    "packages/{daemon,cli,ui,tui}/test/**/*.{ts,tsx,mts,cts}",
    "packages/ui/twin/**/*.{ts,tsx,mts,cts}",
    "packages/daemon/assets/plugins/openrig-core/hooks/scripts/credential-transport.d.mts",
    "packages/cli/scripts/**/*.{mts,cts}",
    "scripts/**/*.{mts,cts}",
  ];
  for (const glob of expectedTypedGlobs) {
    assert.ok(TYPED_FILES.includes(glob), `TYPED_FILES must include ${glob}`);
  }
  assert.ok(
    TYPED_FILES.every((entry) => typeof entry === "string" && !entry.startsWith("!")),
    "TYPED_FILES must not contain negated globs",
  );
  const typeAwareBlocks = config.filter((b) => b.name === "openrig/type-aware");
  assert.equal(typeAwareBlocks.length, 1, "expected exactly one openrig/type-aware block");
  const typeAwareBlock = typeAwareBlocks[0];
  assert.ok(isDeepStrictEqual(typeAwareBlock.files, TYPED_FILES), "openrig/type-aware.files must match TYPED_FILES");
  assert.equal(typeAwareBlock.ignores, undefined, "openrig/type-aware must not declare ignores");
  assert.equal(typeAwareBlock.rules?.[ruleName], "error", `openrig/type-aware must enable ${ruleName} as "error"`);

  // No other config block may configure or override this rule (prevents partial-cohort or weakened shadow blocks).
  const otherRuleBlocks = config.filter((b) => b.name !== "openrig/type-aware" && b.rules && Object.prototype.hasOwnProperty.call(b.rules, ruleName));
  assert.deepEqual(
    otherRuleBlocks.map((b) => b.name ?? "<unnamed>"),
    [],
    `${ruleName} must only be configured in openrig/type-aware (list-free full coverage)`,
  );

  // Global ignore block must not exclude any tracked TypeScript file.
  const trackedTs = execFileSync("git", ["-c", "core.hooksPath=/dev/null", "ls-files", "--", "*.ts", "*.tsx", "*.mts", "*.cts"], {
    cwd: ROOT,
    encoding: "utf8",
  }).split("\n").filter(Boolean);
  assert.ok(trackedTs.length > 0, "control: tracked TypeScript file census must be non-empty");
  const ignoredTs = [];
  for (const rel of trackedTs) {
    if (await eslint.isPathIgnored(join(ROOT, rel))) ignoredTs.push(rel);
  }
  assert.deepEqual(ignoredTs, [], `global ignore block openrig/ignores must not exclude tracked TypeScript files: ${ignoredTs.join(", ")}`);

  // 2. Live resolved config across all 6 TYPED_FILES globs, plus JS and untyped root TS staying off.
  const javascript = await eslint.calculateConfigForFile(join(ROOT, "scripts/lint-eslint.mjs"));
  assert.ok(javascript.rules[ruleName] === undefined || OFF.has(severity(javascript.rules[ruleName])), `${ruleName} must stay off JavaScript`);
  const untypedRootTs = await eslint.calculateConfigForFile(join(ROOT, "packages/cli/vitest.config.ts"));
  assert.ok(untypedRootTs.rules[ruleName] === undefined || OFF.has(severity(untypedRootTs.rules[ruleName])), `${ruleName} must stay off untyped config TS`);

  const allTypedSamples = [
    "packages/daemon/src/startup.ts",
    "packages/daemon/src/domain/stored-json.ts",
    "packages/daemon/test/snapshot-data-boundary.test.ts",
    "packages/cli/src/commands/ps.ts",
    "packages/cli/test/queue.test.ts",
    "packages/ui/src/App.tsx",
    "packages/ui/test/setup.ts",
    "packages/ui/twin/index.ts",
    "packages/tui/src/index.ts",
    "packages/tui/test/helpers/served-seat-status.ts",
    "packages/daemon/assets/plugins/openrig-core/hooks/scripts/credential-transport.d.mts",
    "packages/cli/scripts/example.mts",
    "scripts/example.mts",
  ];
  for (const rel of allTypedSamples) {
    const cfg = await eslint.calculateConfigForFile(join(ROOT, rel));
    assert.equal(severity(cfg.rules[ruleName]), 2, `${ruleName} must be enabled at error on ${rel}`);
  }

  // 3. Positive control probe on a newly covered file (outside former 79-file cohort) and on stored-json.ts.
  const [resNewlyCovered] = await eslint.lintText(
    "export function _probeTypeParam<T>(x: T): void { void x; }\n",
    { filePath: join(ROOT, "packages/daemon/src/startup.ts") },
  );
  assert.ok(resNewlyCovered.messages.some((m) => m.ruleId === ruleName), `expected ${ruleName} control to fire on newly covered file`);
});


test("oi4t.23.103: unified-signatures is enabled at error on cohort files, off on JS, and detects a violation", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const ruleName = "@typescript-eslint/unified-signatures";
  const javascript = await eslint.calculateConfigForFile(join(ROOT, "scripts/lint-eslint.mjs"));
  assert.ok(javascript.rules[ruleName] === undefined || OFF.has(severity(javascript.rules[ruleName])), `${ruleName} must stay off JavaScript`);
  assert.ok(UNIFIED_SIGNATURES_FILES.length >= 1);
  const slice_workspaces_oi4t_23_103_files = [
    "packages/daemon/src/adapters/node-websocket.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_103_files) {
    assert.ok(UNIFIED_SIGNATURES_FILES.includes(relPath), `workspaces-oi4t.23.103 file missing from UNIFIED_SIGNATURES_FILES: ${relPath}`);
  }
  const sample = UNIFIED_SIGNATURES_FILES[0];
  const cfgForSample = await eslint.calculateConfigForFile(join(ROOT, sample));
  assert.equal(severity(cfgForSample.rules[ruleName]), 2);
  const [res] = await eslint.lintText("function _probeUnified(a: string): void; function _probeUnified(a: number): void; function _probeUnified(_a: string | number): void {}", { filePath: join(ROOT, sample) });
  assert.ok(res.messages.some((m) => m.ruleId === ruleName), `expected ${ruleName} on ${sample}`);
});

test("oi4t.23.4: no-non-null-assertion is enabled at error on cohort files, off on JS, and detects a non-null assertion", async () => {
  const rule = "@typescript-eslint/no-non-null-assertion";
  assert.ok(NO_NON_NULL_ASSERTION_FILES.length >= 2251, "cohort positive scope must list at least the 2251 enrolled files");
  const eslint = new ESLint({ cwd: ROOT });
  const javascript = await eslint.calculateConfigForFile(join(ROOT, "scripts/lint-eslint.mjs"));
  assert.ok(javascript.rules[rule] === undefined || OFF.has(severity(javascript.rules[rule])), `${rule} must stay off JavaScript`);
  const slice_workspaces_oi4t_23_5_files = [
    "packages/daemon/src/adapters/agy-protocol.ts",
    "packages/daemon/src/adapters/claude-code-adapter.ts",
    "packages/daemon/src/adapters/codex-runtime-adapter.ts",
    "packages/daemon/src/adapters/connection-ownership.ts",
    "packages/daemon/src/adapters/node-worktree-inventory.ts",
    "packages/daemon/src/adapters/runner-pane-frame.ts",
    "packages/daemon/src/domain/agent-activity-store.ts",
    "packages/daemon/src/domain/claude-compaction-enforcer.ts",
    "packages/daemon/src/domain/code-mode-exec/policy.ts",
    "packages/daemon/src/domain/current-work.ts",
    "packages/daemon/src/domain/execution-view.ts",
    "packages/daemon/src/domain/health/health-passive-ceremony.ts",
    "packages/daemon/src/domain/markdown-address.ts",
    "packages/daemon/src/domain/progress/progress-indexer.ts",
    "packages/daemon/src/domain/provider/agy/agy-pane-patterns.ts",
    "packages/daemon/src/domain/provider/codex/codex-mcp-servers.ts",
    "packages/daemon/src/domain/restore-plan-preview.ts",
    "packages/daemon/src/domain/rig-mode/operating-posture.ts",
    "packages/daemon/src/domain/seat-gate-marker.ts",
    "packages/daemon/src/domain/seat-lifecycle-service.ts",
    "packages/daemon/src/domain/seat-messaging/codex-composer.ts",
    "packages/daemon/src/domain/seat-restart-in-place.ts",
    "packages/daemon/src/domain/skill/skill-catalog.ts",
    "packages/daemon/src/domain/startup-orchestrator.ts",
    "packages/daemon/src/domain/user-settings/settings-browser.ts",
    "packages/daemon/src/domain/workflow/workflow-runtime.ts",
    "packages/daemon/src/domain/worktree-sweep-glob.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_5_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.5 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_6_files = [
    "packages/daemon/src/adapters/sqlite-outbox-entries.ts",
    "packages/daemon/src/domain/agent-manifest.ts",
    "packages/daemon/src/domain/background-held-seat.ts",
    "packages/daemon/src/domain/bootstrap-orchestrator.ts",
    "packages/daemon/src/domain/context-packs/manifest-parser.ts",
    "packages/daemon/src/domain/continuity-policy-materializer.ts",
    "packages/daemon/src/domain/finite-telemetry.ts",
    "packages/daemon/src/domain/gateway/human-registry.ts",
    "packages/daemon/src/domain/gateway/slack/state-store.ts",
    "packages/daemon/src/domain/host-memory-kill.ts",
    "packages/daemon/src/domain/mission-control/mission-control-write-decisions.ts",
    "packages/daemon/src/domain/node-inventory.ts",
    "packages/daemon/src/domain/policies/parked-owner-consumer.ts",
    "packages/daemon/src/domain/provider/codex-limit-banner.ts",
    "packages/daemon/src/domain/provider/codex/codex-hc-floor.ts",
    "packages/daemon/src/domain/provider/provider-service-impl.ts",
    "packages/daemon/src/domain/provider/usage-across-hosts.ts",
    "packages/daemon/src/domain/relaunch-checks.ts",
    "packages/daemon/src/domain/review/brief-spine.ts",
    "packages/daemon/src/domain/rigspec-exporter.ts",
    "packages/daemon/src/domain/rigspec-schema.ts",
    "packages/daemon/src/domain/scope/scope-view-projection.ts",
    "packages/daemon/src/domain/seat-delivery-guard.ts",
    "packages/daemon/src/domain/seat-messaging/seat-fate.ts",
    "packages/daemon/src/domain/slices/slice-indexer.ts",
    "packages/daemon/src/domain/workflow/workflow-exception-escalation.ts",
    "packages/daemon/src/domain/workflow/workflow-guarded-exec-policy.ts",
    "packages/daemon/src/domain/workspace/project-catalog.ts",
    "packages/daemon/src/domain/workspace/project-registration.ts",
    "packages/daemon/src/routes/sessions.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_6_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.6 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_104_files = [
    "packages/daemon/src/adapters/agy-runtime-adapter.ts",
    "packages/daemon/src/adapters/claude-ask-in-modal-guard.ts",
    "packages/daemon/src/adapters/claude-lsp-wrapper.ts",
    "packages/daemon/src/adapters/claude-rig-body-guard.ts",
    "packages/daemon/src/adapters/native-inbox-os.ts",
    "packages/daemon/src/adapters/pi-runner.ts",
    "packages/daemon/src/domain/active-occupant.ts",
    "packages/daemon/src/domain/claude-native-inbox.ts",
    "packages/daemon/src/domain/gateway/slack/slack-subsystem.ts",
    "packages/daemon/src/domain/model-divergence/current-generation-record.ts",
    "packages/daemon/src/domain/proof/judgments.ts",
    "packages/daemon/src/domain/provider/codex/codex-hook-trust.ts",
    "packages/daemon/src/domain/review/compose.ts",
    "packages/daemon/src/domain/review/gather.ts",
    "packages/daemon/src/domain/scope/dot-id.ts",
    "packages/daemon/src/domain/scope/logical-checkbox.ts",
    "packages/daemon/src/domain/seat-effort.ts",
    "packages/daemon/src/domain/seat-messaging/message-pump.ts",
    "packages/daemon/src/domain/seat-messaging/reply-path.ts",
    "packages/daemon/src/domain/skill/skill-audit.ts",
    "packages/daemon/src/domain/steering/steering-composer.ts",
    "packages/daemon/src/domain/stream-classification-worker.ts",
    "packages/daemon/src/domain/topology/multi-rig-launcher.ts",
    "packages/daemon/src/domain/workflow/edg-workflow-executor.ts",
    "packages/daemon/src/domain/worktree-sweep.ts",
    "packages/daemon/src/routes/snapshots.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_104_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.104 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_7_files = [
    "packages/daemon/src/adapters/agy-resume.ts",
    "packages/daemon/src/adapters/bounded-probe-exec.ts",
    "packages/daemon/src/adapters/hc-identity.ts",
    "packages/daemon/src/adapters/node-verified-process-signaler.ts",
    "packages/daemon/src/adapters/node-worktree-removal-facts.ts",
    "packages/daemon/src/adapters/pi-model-overrides.ts",
    "packages/daemon/src/adapters/sqlite-queue-items.ts",
    "packages/daemon/src/adapters/sqlite-rig-materialization-store.ts",
    "packages/daemon/src/daemon-shutdown.ts",
    "packages/daemon/src/domain/bundle/package-manifest.ts",
    "packages/daemon/src/domain/fresh-seat-restore-decision.ts",
    "packages/daemon/src/domain/health/health-context.ts",
    "packages/daemon/src/domain/model-divergence/effective-model-readers.ts",
    "packages/daemon/src/domain/node-launcher.ts",
    "packages/daemon/src/domain/policies/delivery-digest-flush.ts",
    "packages/daemon/src/domain/proof/proof-target-selection.ts",
    "packages/daemon/src/domain/provider/claude/claude-lsp-wrapper.ts",
    "packages/daemon/src/domain/review/fleet-compose.ts",
    "packages/daemon/src/domain/rig-chief-of-staff.ts",
    "packages/daemon/src/domain/runner-vocabulary.ts",
    "packages/daemon/src/domain/seat-launch-environment.ts",
    "packages/daemon/src/domain/seat-mcp-servers.ts",
    "packages/daemon/src/domain/slices/slice-detail-projector.ts",
    "packages/daemon/src/domain/terminal/hc-version.ts",
    "packages/daemon/src/domain/terminal/herdr-app-provider.ts",
    "packages/daemon/src/domain/user-settings/settings-store.ts",
    "packages/daemon/src/domain/workflow/workflow-projector.ts",
    "packages/daemon/src/domain/workflow/workflow-validator.ts",
    "packages/daemon/src/middleware/browser-boundary.ts",
    "packages/daemon/src/routes/queue.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_7_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.7 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_105_files = [
    "packages/daemon/src/adapters/code-mode-executor.ts",
    "packages/daemon/src/adapters/darwin-process-facts.ts",
    "packages/daemon/src/adapters/hc-client.ts",
    "packages/daemon/src/adapters/hc-core-watch.ts",
    "packages/daemon/src/adapters/hc-input.ts",
    "packages/daemon/src/adapters/kernel-authority.ts",
    "packages/daemon/src/adapters/linux-proc-start-clock.ts",
    "packages/daemon/src/adapters/pi-tui-runner.ts",
    "packages/daemon/src/adapters/sqlite-discovery-repository.ts",
    "packages/daemon/src/adapters/sqlite-install-repository.ts",
    "packages/daemon/src/adapters/sqlite-session-records.ts",
    "packages/daemon/src/adapters/sqlite-workflow-instances.ts",
    "packages/daemon/src/adapters/worktree-process-details.ts",
    "packages/daemon/src/domain/agent-images/evidence-guard.ts",
    "packages/daemon/src/domain/bootstrap-repository.ts",
    "packages/daemon/src/domain/bundle/bundle-behaviour.ts",
    "packages/daemon/src/domain/classifier-occupant.ts",
    "packages/daemon/src/domain/composer-prompts.ts",
    "packages/daemon/src/domain/context-packs/default-work-context.ts",
    "packages/daemon/src/domain/context-packs/seat-recap-store.ts",
    "packages/daemon/src/domain/db-migration-backup.ts",
    "packages/daemon/src/domain/edg-continuation/cross-host-continuation-observer.ts",
    "packages/daemon/src/domain/edg-continuation/edg-continuation-service.ts",
    "packages/daemon/src/domain/files/file-read.ts",
    "packages/daemon/src/domain/gateway/slack/slack-delivery.ts",
    "packages/daemon/src/domain/health/health-checkpoints.ts",
    "packages/daemon/src/domain/workflow/workflow-guidance.ts",
    "packages/daemon/src/domain/workflow/workflow-role-resolver.ts",
    "packages/daemon/src/routes/rigspec.ts",
    "packages/daemon/src/routes/startup.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_105_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.105 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_106_files = [
    "packages/daemon/src/domain/idle-seat-alert-notice.ts",
    "packages/daemon/src/domain/managed-blocks.ts",
    "packages/daemon/src/domain/mission-control/mission-control-fleet-cli-capability.ts",
    "packages/daemon/src/domain/model-divergence/population.ts",
    "packages/daemon/src/domain/network/tailnet-address.ts",
    "packages/daemon/src/domain/permission-drift.ts",
    "packages/daemon/src/domain/plugin-discovery-service.ts",
    "packages/daemon/src/domain/plugin-vendor-service.ts",
    "packages/daemon/src/domain/pod-bundle-assembler.ts",
    "packages/daemon/src/domain/policies/idle-gate-qitem.ts",
    "packages/daemon/src/domain/policies/workflow-keepalive.ts",
    "packages/daemon/src/domain/process-table-scan-gate.ts",
    "packages/daemon/src/domain/provider/claude/claude-managed-launch.ts",
    "packages/daemon/src/domain/provider/codex/codex-network-default.ts",
    "packages/daemon/src/domain/provider/codex/codex-seat-socket-launch.ts",
    "packages/daemon/src/domain/provider/host-usage-rollup.ts",
    "packages/daemon/src/domain/provider/pi/pi-version-notice.ts",
    "packages/daemon/src/domain/provider/provider-seat-accounts.ts",
    "packages/daemon/src/domain/provider/provider-signals.ts",
    "packages/daemon/src/domain/queue/queue-pickup.ts",
    "packages/daemon/src/domain/rig-ref.ts",
    "packages/daemon/src/domain/scope/scope-approve.ts",
    "packages/daemon/src/domain/seat-attention-reconciler.ts",
    "packages/daemon/src/domain/seat-messaging/far-seat.ts",
    "packages/daemon/src/domain/seat-question-policy.ts",
    "packages/daemon/src/domain/seat/seat.ts",
    "packages/daemon/src/domain/simulator-lifecycle.ts",
    "packages/daemon/src/domain/skill/skill-catalog-git-judge.ts",
    "packages/daemon/src/domain/startup-role-delivery.ts",
    "packages/daemon/src/domain/startup-submission-evidence.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_106_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.106 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_8_files = [
    "packages/daemon/src/domain/permission-policy/policy-spec.ts",
    "packages/daemon/src/domain/policies/delivery-deferral.ts",
    "packages/daemon/src/domain/projection-planner.ts",
    "packages/daemon/src/domain/provider/claude-usage-windows.ts",
    "packages/daemon/src/domain/provider/provider-collect.ts",
    "packages/daemon/src/domain/recorded-spec-source-judge.ts",
    "packages/daemon/src/domain/request-phase-observer.ts",
    "packages/daemon/src/domain/requirements-probe.ts",
    "packages/daemon/src/domain/resume-identity.ts",
    "packages/daemon/src/domain/rig-edge-service.ts",
    "packages/daemon/src/domain/rig-expansion-service.ts",
    "packages/daemon/src/domain/rig-lifecycle-service.ts",
    "packages/daemon/src/domain/rig-mode/rig-mode-validator.ts",
    "packages/daemon/src/domain/rig-spec-source-service.ts",
    "packages/daemon/src/domain/rig-topology-decisions.ts",
    "packages/daemon/src/domain/rigspec-preflight.ts",
    "packages/daemon/src/domain/runtime-verifier.ts",
    "packages/daemon/src/domain/scope/attestation-lineage.generated.ts",
    "packages/daemon/src/domain/scope/audit-tree.ts",
    "packages/daemon/src/domain/scope/scaffold-placeholder.ts",
    "packages/daemon/src/domain/seat-handover-service.ts",
    "packages/daemon/src/domain/seat-identity-reconciler.ts",
    "packages/daemon/src/domain/seat-lost-health.ts",
    "packages/daemon/src/domain/seat-messaging/far-daemon.ts",
    "packages/daemon/src/domain/seat-messaging/message-health.ts",
    "packages/daemon/src/domain/seat-messaging/message-ledger.ts",
    "packages/daemon/src/domain/seat-messaging/remote-acceptance.ts",
    "packages/daemon/src/domain/seat-messaging/seat-occupant.ts",
    "packages/daemon/src/domain/seat-name-resolution.ts",
    "packages/daemon/src/domain/seat-startup-source.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_8_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.8 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_110_files = [
    "packages/daemon/src/domain/seat-status-service.ts",
    "packages/daemon/src/domain/seat-structural-activity-service.ts",
    "packages/daemon/src/domain/seat-switch-client-service.ts",
    "packages/daemon/src/domain/seat-tasks/seat-tasks-command.ts",
    "packages/daemon/src/domain/session-reconciler.ts",
    "packages/daemon/src/domain/session-registry.ts",
    "packages/daemon/src/domain/shadow-capture.ts",
    "packages/daemon/src/domain/skill/skill-discovery.ts",
    "packages/daemon/src/domain/snapshot-repository.ts",
    "packages/daemon/src/domain/spec-library-service.ts",
    "packages/daemon/src/domain/stream-store.ts",
    "packages/daemon/src/domain/surge-seat.ts",
    "packages/daemon/src/domain/terminal/hc-unsettled-health.ts",
    "packages/daemon/src/domain/terminal/pane-binding-observation.ts",
    "packages/daemon/src/domain/terminal/terminal-service.ts",
    "packages/daemon/src/domain/transcript-store.ts",
    "packages/daemon/src/domain/view-projector.ts",
    "packages/daemon/src/domain/wake-resolver.ts",
    "packages/daemon/src/domain/watchdog-registration-observation.ts",
    "packages/daemon/src/domain/whoami-service.ts",
    "packages/daemon/src/domain/workflow/slice-workflow-binding.ts",
    "packages/daemon/src/domain/workflow/workflow-boot-sweep.ts",
    "packages/daemon/src/domain/workflow/workflow-exception-router.ts",
    "packages/daemon/src/domain/workflow/workflow-human-destination.ts",
    "packages/daemon/src/domain/worktree-sweep-service.ts",
    "packages/daemon/src/domain/worktree/worktree-process-classification.ts",
    "packages/daemon/src/routes/gateway.ts",
    "packages/daemon/src/routes/mission-control.ts",
    "packages/daemon/src/routes/projects.ts",
    "packages/daemon/src/routes/proof.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_110_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.110 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_111_files = [
    "packages/daemon/src/routes/seat.ts",
    "packages/daemon/src/routes/transport.ts",
    "packages/daemon/src/routes/up.ts",
    "packages/daemon/src/routes/workspace.ts",
    "packages/daemon/src/terminal/TerminalSessionBroker.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_111_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.111 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_107_files = [
    "packages/daemon/src/domain/startup-validation.ts",
    "packages/daemon/src/domain/terminal/terminal-grid.ts",
    "packages/daemon/src/domain/transcript-rotation.ts",
    "packages/daemon/src/domain/workflow/workflow-instance-store.ts",
    "packages/daemon/src/domain/workflow/workflow-reconciliation.ts",
    "packages/daemon/src/domain/workspace/frontmatter-validator.ts",
    "packages/daemon/src/index.ts",
    "packages/daemon/src/routes/activity.ts",
    "packages/daemon/src/routes/attention.ts",
    "packages/daemon/src/routes/health-diagnosis.ts",
    "packages/daemon/src/routes/missions.ts",
    "packages/daemon/src/routes/rig-spec-source.ts",
    "packages/daemon/src/routes/terminal-ws.ts",
    "packages/daemon/src/startup.ts",
    "packages/daemon/src/adapters/code-mode-mcp-server.ts",
    "packages/daemon/src/adapters/codex-app-server-socket.ts",
    "packages/daemon/src/adapters/command-seat-tasks.ts",
    "packages/daemon/src/adapters/hc-capture.ts",
    "packages/daemon/src/adapters/mcp-tool-filter-proxy.ts",
    "packages/daemon/src/adapters/node-agent-image-shelf.ts",
    "packages/daemon/src/adapters/node-codex-app-server.ts",
    "packages/daemon/src/adapters/node-edg-process-executor.ts",
    "packages/daemon/src/adapters/node-in-place-restart-io.ts",
    "packages/daemon/src/adapters/node-seat-launch-environment-files.ts",
    "packages/daemon/src/adapters/owned-temp.ts",
    "packages/daemon/src/adapters/pi-resume.ts",
    "packages/daemon/src/adapters/pi-runner-protocol.ts",
    "packages/daemon/src/adapters/pi-settings.ts",
    "packages/daemon/src/adapters/skill-catalog-git-reads.ts",
    "packages/daemon/src/adapters/sqlite-classification-attempts.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_107_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.107 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_108_files = [
    "packages/daemon/src/adapters/sqlite-guard-node-targets.ts",
    "packages/daemon/src/adapters/sqlite-mission-control-audit-search.ts",
    "packages/daemon/src/adapters/sqlite-package-repository.ts",
    "packages/daemon/src/adapters/sqlite-seat-reader.ts",
    "packages/daemon/src/adapters/sqlite-transcript-sessions.ts",
    "packages/daemon/src/adapters/unrepresented-seat-prompt-notice.ts",
    "packages/daemon/src/domain/archived-rig.ts",
    "packages/daemon/src/domain/bundle/author-bundle-vendoring.ts",
    "packages/daemon/src/domain/bundle/bundle-assembler.ts",
    "packages/daemon/src/domain/bundle/bundle-content-routing.ts",
    "packages/daemon/src/domain/bundle/bundle-install-context.ts",
    "packages/daemon/src/domain/bundle/bundle-install-policy.ts",
    "packages/daemon/src/domain/bundle/package-install-service.ts",
    "packages/daemon/src/domain/classification-sources.ts",
    "packages/daemon/src/domain/context-packs/context-pack-library-service.ts",
    "packages/daemon/src/domain/context-packs/profile-composer.ts",
    "packages/daemon/src/domain/crash/crash-cart-detect.ts",
    "packages/daemon/src/domain/cwd-resolution.ts",
    "packages/daemon/src/domain/declared-configuration.ts",
    "packages/daemon/src/domain/edg/edg-summary.ts",
    "packages/daemon/src/domain/edg/edg-validator.ts",
    "packages/daemon/src/domain/external-install-executor.ts",
    "packages/daemon/src/domain/feed/attention-aggregator.ts",
    "packages/daemon/src/domain/gateway/human-readiness.ts",
    "packages/daemon/src/domain/gateway/slack/socket-inbound.ts",
    "packages/daemon/src/domain/graph-projection.ts",
    "packages/daemon/src/domain/health/health-diagnosis.ts",
    "packages/daemon/src/domain/health/human-inbox-waiting-health.ts",
    "packages/daemon/src/domain/host-readiness.ts",
    "packages/daemon/src/domain/hosts/hosts-registry-writer.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_108_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.108 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_109_files = [
    "packages/daemon/src/domain/idle-seat-alert.ts",
    "packages/daemon/src/domain/inbox-decisions.ts",
    "packages/daemon/src/domain/kernel-boot.ts",
    "packages/daemon/src/domain/launch-failure-classification.ts",
    "packages/daemon/src/domain/mission-control/mission-control-read-layer.ts",
    "packages/daemon/src/domain/model-error-loop-state.ts",
    "packages/daemon/src/domain/native-inbox-settlement.ts",
    "packages/daemon/src/domain/network/remote-write-policy.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_109_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.109 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_48_files = [
    "packages/cli/test/queue.test.ts",
    "packages/cli/test/cross-host-http.test.ts",
    "packages/cli/test/bundle.test.ts",
    "packages/cli/test/ps-compact.test.ts",
    "packages/cli/test/worktree-sweep.test.ts",
    "packages/cli/test/ps.test.ts",
    "packages/cli/test/start.test.ts",
    "packages/cli/test/seat.test.ts",
    "packages/cli/test/harnesstax-declared-configurations.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_48_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.48 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_49_files = [
    "packages/cli/test/worktree-sweep-adapters.test.ts",
    "packages/cli/test/daemon-lifecycle.test.ts",
    "packages/cli/test/host.test.ts",
    "packages/cli/test/refusal-hint-verbs-census.test.ts",
    "packages/cli/test/preflight.test.ts",
    "packages/cli/test/remote-http-ops.test.ts",
    "packages/cli/test/seat-lifecycle-verbs.test.ts",
    "packages/cli/test/mcp-server.test.ts",
    "packages/cli/test/queue-write-receipt.test.ts",
    "packages/cli/test/restore-packet.test.ts",
    "packages/cli/test/gateway-human-lifecycle-verb.test.ts",
    "packages/cli/test/send.test.ts",
    "packages/cli/src/lib/scope/progress-edit.ts",
    "packages/cli/test/policy.test.ts",
    "packages/cli/test/project-worker-entry.test.ts",
    "packages/cli/test/create-grow.test.ts",
    "packages/cli/test/compact-plan.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_49_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.49 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_50_files = [
    "packages/cli/test/doctor-seat-path-head.test.ts",
    "packages/cli/test/up.test.ts",
    "packages/cli/test/usage.test.ts",
    "packages/cli/test/095g-healthz-redirect.test.ts",
    "packages/cli/test/scope-commands.test.ts",
    "packages/cli/test/bundle-formats.test.ts",
    "packages/cli/test/chatroom.test.ts",
    "packages/cli/test/scope-slice-claims.test.ts",
    "packages/cli/test/doctor-spec-conformance.test.ts",
    "packages/cli/test/project-jev.test.ts",
    "packages/cli/test/ps-http.test.ts",
    "packages/cli/test/file-transfer.test.ts",
    "packages/cli/test/up-restore-decision.test.ts",
    "packages/cli/src/commands/heartbeat.ts",
    "packages/cli/test/context-address-fork.test.ts",
    "packages/cli/test/gateway-human-registry-verb.test.ts",
    "packages/cli/test/read-defaults.test.ts",
    "packages/cli/test/rig-mode.test.ts",
    "packages/cli/test/setup.test.ts",
    "packages/cli/test/slice15-cli-contract.test.ts",
    "packages/cli/test/add-remove-timeout.test.ts",
    "packages/cli/test/bundle-link-commands.test.ts",
    "packages/cli/test/cross-host-commands.test.ts",
    "packages/cli/test/g2ss-health-probes.test.ts",
    "packages/cli/test/host-bindings.test.ts",
    "packages/cli/test/roster.test.ts",
    "packages/cli/src/commands/add.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_50_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.50 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_51_files = [
    "packages/cli/test/scope-audit.test.ts",
    "packages/cli/test/whoami.test.ts",
    "packages/cli/src/local-reading.ts",
    "packages/cli/test/bundle-behaviour.test.ts",
    "packages/cli/test/compact-plan-inventory-http.test.ts",
    "packages/cli/test/proof-project-flag.test.ts",
    "packages/cli/test/scope-dot-id.test.ts",
    "packages/cli/test/slack-cutover-cli.test.ts",
    "packages/cli/test/watchdog.test.ts",
    "packages/cli/test/workspace-doctor-cli.test.ts",
    "packages/cli/test/of288-command-delimiting.test.ts",
    "packages/cli/test/project.test.ts",
    "packages/cli/test/seat-queued.test.ts",
    "packages/cli/test/slack-manifest-cli.test.ts",
    "packages/cli/test/up-project-rig-existing.test.ts",
    "packages/cli/src/commands/ps.ts",
    "packages/cli/src/commands/start.ts",
    "packages/cli/src/lib/file-transfer.ts",
    "packages/cli/test/agent-image.test.ts",
    "packages/cli/test/bootstrap-source-paths.test.ts",
    "packages/cli/test/package.test.ts",
    "packages/cli/test/progress-ui-conformance.test.ts",
    "packages/cli/test/proof.test.ts",
    "packages/cli/test/stream.test.ts",
    "packages/cli/test/view.test.ts",
    "packages/cli/src/daemon-lifecycle.ts",
    "packages/cli/src/lib/scope/dot-id.ts",
    "packages/cli/src/queue-receipt.ts",
    "packages/cli/test/b67f-connection-auth.test.ts",
    "packages/cli/test/context-auto-start.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_51_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.51 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_139_files = [
    "packages/cli/test/graph-command.test.ts",
    "packages/cli/test/hc-health.real.test.ts",
    "packages/cli/test/host-select.test.ts",
    "packages/cli/test/launch.test.ts",
    "packages/cli/test/mission-composition.test.ts",
    "packages/cli/test/ps-model-error-loop.test.ts",
    "packages/cli/test/queue-cross-host-cli.test.ts",
    "packages/cli/test/queue-destination-advisory.test.ts",
    "packages/cli/test/scope-approve-workspace.test.ts",
    "packages/cli/test/scope-fs-spec-md.test.ts",
    "packages/cli/test/send-file-process.test.ts",
    "packages/cli/test/slack-channel-map-cli.test.ts",
    "packages/cli/test/snapshot-restore.test.ts",
    "packages/cli/test/terminal.test.ts",
    "packages/cli/test/whoami-host-hint.test.ts",
    "packages/cli/src/commands/proof.ts",
    "packages/cli/src/commands/scope.ts",
    "packages/cli/src/commands/setup.ts",
    "packages/cli/src/commands/up.ts",
    "packages/cli/src/commands/walk.ts",
    "packages/cli/src/commands/queue.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_139_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.139 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_52_files = [
    "packages/cli/src/config-store.ts",
    "packages/cli/src/launch-plan-guard.ts",
    "packages/cli/src/lib/scope/logical-checkbox.ts",
    "packages/cli/src/release-surface/surface-diff.ts",
    "packages/cli/test/ask-wake-cli.test.ts",
    "packages/cli/test/bootstrap-http-errors.test.ts",
    "packages/cli/test/bootstrap.test.ts",
    "packages/cli/test/broadcast.test.ts",
    "packages/cli/test/client-endpoint.test.ts",
    "packages/cli/test/hc-health.test.ts",
    "packages/cli/test/host-ls-identity.test.ts",
    "packages/cli/test/library-list-http-errors.test.ts",
    "packages/cli/test/ob79-4-guided-2xx-refusal.test.ts",
    "packages/cli/test/of289-host-delimiting.test.ts",
    "packages/cli/test/ps-held-messages.test.ts",
    "packages/cli/test/ps-seat-posture.test.ts",
    "packages/cli/test/rig.test.ts",
    "packages/cli/test/session-admin-auth-headers.test.ts",
    "packages/cli/test/terminal-open-daemon-route.test.ts",
    "packages/cli/test/terminal-token-verbs.test.ts",
    "packages/cli/test/transport-client-budget-census.test.ts",
    "packages/cli/test/walk-profile.test.ts",
    "packages/cli/test/workflow.test.ts",
    "packages/cli/test/worktree-gc-weaq.test.ts",
    "packages/cli/test/worktree-gc.test.ts",
    "packages/cli/src/commands/restore-packet.ts",
    "packages/cli/src/commands/restore.ts",
    "packages/cli/src/commands/send.ts",
    "packages/cli/src/commands/specs.ts",
    "packages/cli/src/commands/workflow-render.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_52_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.52 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_140_files = [
    "packages/cli/src/host-bindings.ts",
    "packages/cli/src/lib/bundle-source.ts",
    "packages/cli/src/queue-read-compact.ts",
    "packages/cli/src/release-surface/extract-surface.ts",
    "packages/cli/test/add.test.ts",
    "packages/cli/test/ask-wake.test.ts",
    "packages/cli/test/client-body-timeout.test.ts",
    "packages/cli/test/clkz-darwin-seat-auth.test.ts",
    "packages/cli/test/context-install-suffixes.test.ts",
    "packages/cli/test/context-work-install.test.ts",
    "packages/cli/test/cross-host-executor.test.ts",
    "packages/cli/test/daemon-lifecycle-status.test.ts",
    "packages/cli/test/edg-jev-selector.test.ts",
    "packages/cli/test/fetch-with-timeout.test.ts",
    "packages/cli/test/file-command.test.ts",
    "packages/cli/test/fresh-seat-advice.test.ts",
    "packages/cli/test/home-token-owned-start.test.ts",
    "packages/cli/test/parked-verb.test.ts",
    "packages/cli/test/provider.test.ts",
    "packages/cli/test/ps-resources.test.ts",
    "packages/cli/test/queue-handoff-unknown-closure-doc.test.ts",
    "packages/cli/test/queue-id-compatibility.test.ts",
    "packages/cli/test/release-surface.test.ts",
    "packages/cli/test/s03-permissions-cli.test.ts",
    "packages/cli/test/scope-audit-shadowed-node.test.ts",
    "packages/cli/test/scope-fs.test.ts",
    "packages/cli/test/seat-set-resume-token.test.ts",
    "packages/cli/test/shared-tui.test.ts",
    "packages/cli/test/team-permission-parser.test.ts",
    "packages/cli/test/topology-trace.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_140_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.140 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_141_files = [
    "packages/cli/test/walk.test.ts",
    "packages/cli/test/workflow-bound-rig-cli.test.ts",
    "packages/cli/src/commands/agent-image.ts",
    "packages/cli/src/commands/broadcast.ts",
    "packages/cli/src/commands/capture.ts",
    "packages/cli/src/commands/doctor.ts",
    "packages/cli/src/commands/host.ts",
    "packages/cli/src/commands/rig.ts",
    "packages/cli/src/commands/slack.ts",
    "packages/cli/src/commands/whoami.ts",
    "packages/cli/src/commands/workflow.ts",
    "packages/cli/src/lib/context-git.ts",
    "packages/cli/src/lib/scope/scope-fs.ts",
    "packages/cli/src/lib/scope/templates.ts",
    "packages/cli/src/lib/scope/trust.ts",
    "packages/cli/src/lib/work-install.ts",
    "packages/cli/src/mcp-server.ts",
    "packages/cli/src/rig-handle.ts",
    "packages/cli/src/seat-guard-health.ts",
    "packages/cli/src/seat-path-head.ts",
    "packages/cli/src/worktree-sweep.ts",
    "packages/cli/test/bundle-link-legacy.test.ts",
    "packages/cli/test/capture.test.ts",
    "packages/cli/test/client-sends-no-token.test.ts",
    "packages/cli/test/config-atomic-write.test.ts",
    "packages/cli/test/context-local-install-failure.test.ts",
    "packages/cli/test/destroy-hc.test.ts",
    "packages/cli/test/destroy-target-refusal.test.ts",
    "packages/cli/test/doctor-executor.test.ts",
    "packages/cli/test/down-folder.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_141_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.141 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_142_files = [
    "packages/cli/test/export-import.test.ts",
    "packages/cli/test/home-token-chokepoint-census.test.ts",
    "packages/cli/test/keeping-a-watch-doc.test.ts",
    "packages/cli/test/ldf4-claim-adopt-cli.test.ts",
    "packages/cli/test/provider-usage-windows.test.ts",
    "packages/cli/test/ps-node-id.test.ts",
    "packages/cli/test/ps-pda-held.test.ts",
    "packages/cli/test/queue-forwarded-response-outcome.test.ts",
    "packages/cli/test/queue-read-compact.test.ts",
    "packages/cli/test/s4jl-destroy-ownership.test.ts",
    "packages/cli/test/scope-reapprove-cli.test.ts",
    "packages/cli/test/send-http-host-effect.test.ts",
    "packages/cli/test/start-readiness.test.ts",
    "packages/cli/test/status.test.ts",
    "packages/cli/test/worktree-gc-self.test.ts",
    "packages/cli/src/bundle-behaviour.ts",
    "packages/cli/src/cli-error.ts",
    "packages/cli/src/commands/ask.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_142_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.142 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_53_files = [
    "packages/cli/src/commands/chatroom.ts",
    "packages/cli/src/commands/compact-plan.ts",
    "packages/cli/src/commands/context.ts",
    "packages/cli/src/commands/destroy.ts",
    "packages/cli/src/commands/file.ts",
    "packages/cli/src/commands/graph.ts",
    "packages/cli/src/commands/grow.ts",
    "packages/cli/src/commands/package.ts",
    "packages/cli/src/commands/parked.ts",
    "packages/cli/src/commands/policy.ts",
    "packages/cli/src/commands/project-jev.ts",
    "packages/cli/src/commands/project.ts",
    "packages/cli/src/commands/provider.ts",
    "packages/cli/src/commands/reconcile-session.ts",
    "packages/cli/src/commands/shrink.ts",
    "packages/cli/src/commands/transcript.ts",
    "packages/cli/src/host-registry.ts",
    "packages/cli/src/lib/bundle-check.ts",
    "packages/cli/src/lib/context-install.ts",
    "packages/cli/src/lib/permission-policy/policy-spec.ts",
    "packages/cli/src/lib/scope/attestation-lineage.ts",
    "packages/cli/src/lib/scope/mission-composition.ts",
    "packages/cli/src/lib/scope/scaffold-placeholder.ts",
    "packages/cli/src/node-support.ts",
    "packages/cli/src/release-surface/affected-skills.ts",
    "packages/cli/src/release-surface/generate.ts",
    "packages/cli/src/remote-host-ops.ts",
    "packages/cli/src/rig-folder.ts",
    "packages/cli/src/shared-tui.ts",
    "packages/cli/test/0xcq-doctor-owner-check.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_53_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.53 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_143_files = [
    "packages/cli/test/affected-skills-corpus.test.ts",
    "packages/cli/test/agent.test.ts",
    "packages/cli/test/bundle-behaviour-command.test.ts",
    "packages/cli/test/bundle-check.test.ts",
    "packages/cli/test/bundle-configuration.test.ts",
    "packages/cli/test/bundle-source.test.ts",
    "packages/cli/test/claude-versioned-attention.test.ts",
    "packages/cli/test/client-home-destination.test.ts",
    "packages/cli/test/client.test.ts",
    "packages/cli/test/clkz-refusal-output.test.ts",
    "packages/cli/test/context.test.ts",
    "packages/cli/test/d3a7-daemon-status-schema.test.ts",
    "packages/cli/test/daemon-listening.test.ts",
    "packages/cli/test/daemon-start-port.test.ts",
    "packages/cli/test/damaged-rows-display.test.ts",
    "packages/cli/test/doctor-host-readiness.test.ts",
    "packages/cli/test/doctor-seat-guard.test.ts",
    "packages/cli/test/doctor.test.ts",
    "packages/cli/test/down.test.ts",
    "packages/cli/test/env.test.ts",
    "packages/cli/test/fixtures/refusal-hint-reference.ts",
    "packages/cli/test/fork.test.ts",
    "packages/cli/test/g2ss-d-guided-redirect.test.ts",
    "packages/cli/test/graph-seat-guard.test.ts",
    "packages/cli/test/hc-core-probe.real.test.ts",
    "packages/cli/test/heartbeat-proof-timezone.test.ts",
    "packages/cli/test/heartbeat.test.ts",
    "packages/cli/test/helpers/advised-command.ts",
    "packages/cli/test/host-add-by-url.test.ts",
    "packages/cli/test/host-bindings-guarded.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_143_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.143 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_144_files = [
    "packages/cli/test/host-doctor-daemon-health.test.ts",
    "packages/cli/test/host-registry-http.test.ts",
    "packages/cli/test/launch-status-cli-sites-parity.test.ts",
    "packages/cli/test/local-reading.test.ts",
    "packages/cli/test/lwx3-peer-refusal.test.ts",
    "packages/cli/test/ng4h-owner-retry.test.ts",
    "packages/cli/test/node-runtime-gate-census.test.ts",
    "packages/cli/test/ob79-7-human-refusal.test.ts",
    "packages/cli/test/ob79-8-json-redirect-refusal.test.ts",
    "packages/cli/test/ob79-9-human-healthz-refusal.test.ts",
    "packages/cli/test/ps-current-rig.test.ts",
    "packages/cli/test/ps-pl012-context-usage.test.ts",
    "packages/cli/test/ps-pl019-active.test.ts",
    "packages/cli/test/queue-update-metadata-reject-cli.test.ts",
    "packages/cli/test/refusal-hint-routes.test.ts",
    "packages/cli/test/restore-check.test.ts",
    "packages/cli/test/restore.test.ts",
    "packages/cli/test/rig-audit-culture-guard.test.ts",
    "packages/cli/test/scope-progress.test.ts",
    "packages/cli/test/seat-process-scan-tripwire.test.ts",
    "packages/cli/test/setup-output.test.ts",
    "packages/cli/test/shared-tui.real.test.ts",
    "packages/cli/test/specs.test.ts",
    "packages/cli/test/start-kernel-evidence.test.ts",
    "packages/cli/test/telemetry.test.ts",
    "packages/cli/test/transcript-read-token-census.test.ts",
    "packages/cli/test/transcript-startup-config.test.ts",
    "packages/cli/test/up-archive-notice-render.test.ts",
    "packages/cli/test/up-attention-render.test.ts",
    "packages/cli/test/wake-after-invalid-duration.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_144_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.144 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_145_files = [
    "packages/cli/test/workflow-acceptance-cli.test.ts",
    "packages/cli/test/workflow-command-refusal-hint.test.ts",
    "packages/cli/test/workflow-follow-refusal-hint.test.ts",
    "packages/cli/test/workflow-follow.test.ts",
    "packages/cli/test/workflow-ux.test.ts",
    "packages/cli/test/workspaces-3ctl-start-under-load.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_145_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.145 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_56_files = [
    "packages/tui/test/socket-view-query.test.ts",
    "packages/tui/test/hydrate.test.ts",
    "packages/tui/test/founder-live-qa-correction.test.ts",
    "packages/tui/test/topology-view.test.ts",
    "packages/tui/test/pulse-view.test.ts",
    "packages/tui/test/motion.test.ts",
    "packages/tui/test/pulse-live.test.ts",
    "packages/tui/test/content-selection-visible.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_56_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.56 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_57_files = [
    "packages/tui/test/workflow-journey.test.ts",
    "packages/tui/test/execution-view.test.ts",
    "packages/tui/src/render.ts",
    "packages/tui/test/navigator-reskin.test.ts",
    "packages/tui/test/daemon-answers-real.test.ts",
    "packages/tui/test/scopes-view.test.ts",
    "packages/tui/test/graph-edge-route.test.ts",
    "packages/tui/test/health-view.test.ts",
    "packages/tui/test/mission-outcomes.test.ts",
    "packages/tui/test/reading-journey.test.ts",
    "packages/tui/test/render-regressions.test.ts",
    "packages/tui/src/stylize.ts",
    "packages/tui/test/instance-mission-control.test.ts",
    "packages/tui/src/execution/execution-model.ts",
    "packages/tui/src/topology/runtime-marks.ts",
    "packages/tui/test/runtime-marks.test.ts",
    "packages/tui/test/terminal-journey.test.ts",
    "packages/tui/src/startup.ts",
    "packages/tui/test/command-palette.test.ts",
    "packages/tui/src/navigator.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_57_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.57 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_58_files = [
    "packages/tui/test/crash-cart-view.test.ts",
    "packages/tui/test/names-use-the-width.test.ts",
    "packages/tui/test/s04-corrected-entry.test.ts",
    "packages/tui/test/state.test.ts",
    "packages/tui/test/down-moves-every-press.test.ts",
    "packages/tui/test/health-table-shows-finding.test.ts",
    "packages/tui/test/config-journey.test.ts",
    "packages/tui/test/everyday-usability.test.ts",
    "packages/tui/test/live.test.ts",
    "packages/tui/test/presentation-guidance.test.ts",
    "packages/tui/test/production-composed-system.test.ts",
    "packages/tui/test/seat-detail-keeps-posture-time.test.ts",
    "packages/tui/test/spec-graph-launch.test.ts",
    "packages/tui/src/pulse/render-pulse.ts",
    "packages/tui/test/damaged-row-display.test.ts",
    "packages/tui/test/explorer-cursor-follows-open-item.test.ts",
    "packages/tui/test/helpers/tui-harness.ts",
    "packages/tui/test/project-navigation.test.ts",
    "packages/tui/src/commands/completion.ts",
    "packages/tui/src/state.ts",
    "packages/tui/test/agent-detail-runtime-unknown.test.ts",
    "packages/tui/test/command-context-composition.test.ts",
    "packages/tui/test/fleet-events.test.ts",
    "packages/tui/test/opho-refusal-inflight.test.ts",
    "packages/tui/test/rig-presence.test.ts",
    "packages/tui/test/slack-manifest-connections.test.ts",
    "packages/tui/test/socket-concurrency.test.ts",
    "packages/tui/src/execution/workflow-model.ts",
    "packages/tui/src/main.ts",
    "packages/tui/src/reading.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_58_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.58 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_150_files = [
    "packages/tui/src/topology/styles/hatchet.ts",
    "packages/tui/test/actions.test.ts",
    "packages/tui/test/address-from-any-page.test.ts",
    "packages/tui/test/agent-member-name.test.ts",
    "packages/tui/test/connections-journey.test.ts",
    "packages/tui/test/ctrl-c-quits-and-q-shown.test.ts",
    "packages/tui/test/health-daemon-words.test.ts",
    "packages/tui/test/imsb-workflow-receipt-provenance.test.ts",
    "packages/tui/test/one-local-time.test.ts",
    "packages/tui/test/polish-focus.test.ts",
    "packages/tui/test/running-tool.test.ts",
    "packages/tui/test/stylize.test.ts",
    "packages/tui/test/ztzw-relayed-provenance-render.test.ts",
    "packages/tui/src/config/config-model.ts",
    "packages/tui/src/health/health-model.ts",
    "packages/tui/test/attention.test.ts",
    "packages/tui/test/crash-cart-restore-lifecycle.test.ts",
    "packages/tui/test/crash-cart-restore-render.test.ts",
    "packages/tui/test/daemon-client.test.ts",
    "packages/tui/test/explorer-absence.test.ts",
    "packages/tui/test/parity-content.test.ts",
    "packages/tui/test/parity.test.ts",
    "packages/tui/test/rig-presence-ended-seats.test.ts",
    "packages/tui/test/usage-journey.test.ts",
    "packages/tui/src/detail.ts",
    "packages/tui/src/hydrate.ts",
    "packages/tui/src/input.ts",
    "packages/tui/src/observe/view-digest.ts",
    "packages/tui/src/theme.ts",
    "packages/tui/src/topology/canvas.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_150_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.150 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_151_files = [
    "packages/tui/src/topology/styles/braille.ts",
    "packages/tui/test/activity-stream-deadline.test.ts",
    "packages/tui/test/command-error-visible.test.ts",
    "packages/tui/test/crash-cart-triage.test.ts",
    "packages/tui/test/daemon-down-mid-session.test.ts",
    "packages/tui/test/health-age-since-start.test.ts",
    "packages/tui/test/held-seat.test.ts",
    "packages/tui/src/attention/attention-model.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_151_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.151 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_59_files = [
    "packages/tui/test/ob79-refusal-document.test.ts",
    "packages/tui/test/opho-event-body.test.ts",
    "packages/tui/test/queue-sample-coverage.test.ts",
    "packages/tui/test/render-no-runtime-io.test.ts",
    "packages/tui/test/s08-rig-terminal-link.test.ts",
    "packages/tui/test/seat-status-served.test.ts",
    "packages/tui/test/spec-launch-signal.test.ts",
    "packages/tui/src/commands/help.ts",
    "packages/tui/src/crash-cart/crash-cart-model.ts",
    "packages/tui/src/live.ts",
    "packages/tui/src/motion.ts",
    "packages/tui/test/activity-stream-response.test.ts",
    "packages/tui/test/attention-count-real.test.ts",
    "packages/tui/test/command-registry-parity.test.ts",
    "packages/tui/test/cost-journey.test.ts",
    "packages/tui/test/crash-cart-restore-words.test.ts",
    "packages/tui/test/drill-rereads-unknown-name.test.ts",
    "packages/tui/test/explorer-rig-state-shown.test.ts",
    "packages/tui/test/feed-source-continuity.test.ts",
    "packages/tui/test/graph-detached-glyph.test.ts",
    "packages/tui/test/helpers/daemon-answers.ts",
    "packages/tui/test/home-end-keys.test.ts",
    "packages/tui/test/ledger-explorer.test.ts",
    "packages/tui/test/live-events.test.ts",
    "packages/tui/test/mismatch-producer-to-screen.test.ts",
    "packages/tui/test/mission-unread-sources-real.test.ts",
    "packages/tui/test/needs-input-feed-agreement.test.ts",
    "packages/tui/test/open-window.test.ts",
    "packages/tui/test/opho-startup-shape-types.test.ts",
    "packages/tui/test/organizer.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_59_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.59 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_152_files = [
    "packages/tui/test/refresh-selection-after-open.test.ts",
    "packages/tui/test/rig-word-from-seats.test.ts",
    "packages/tui/test/seat-detail-activity-words.test.ts",
    "packages/tui/test/socket-commands-query.test.ts",
    "packages/tui/test/socket.test.ts",
    "packages/tui/test/startup-connection.test.ts",
    "packages/tui/test/startup.test.ts",
    "packages/tui/test/tab-marker.test.ts",
    "packages/tui/test/usage-hosts-journey.test.ts",
    "packages/tui/test/workflow-wake-pending.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_152_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.152 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_54_files = [
    "packages/ui/test/storytelling-feed-adapter.test.ts",
    "packages/ui/test/package-detail.test.tsx",
    "packages/ui/test/focused-terminal-reconnect.test.tsx",
    "packages/ui/test/story-graph-model.test.ts",
    "packages/ui/test/p5-2-host-multi-rig-graph.test.tsx",
    "packages/ui/test/twin-a11y-scan-cleanup.test.ts",
    "packages/ui/src/components/markdown/MarkdownViewer.tsx",
    "packages/ui/test/storytelling-primitives.test.ts",
    "packages/ui/test/terminal-launcher.test.tsx",
    "packages/ui/twin/fetch-stub.ts",
    "packages/ui/test/rig-graph.test.tsx",
    "packages/ui/test/warning-ink-contrast.test.ts",
    "packages/ui/test/bootstrap-wizard.test.tsx",
    "packages/ui/test/install-plan-noop-contrast.test.ts",
    "packages/ui/test/install-stepper-contrast.test.ts",
    "packages/ui/src/lib/graph-layout.ts",
    "packages/ui/test/feed-multi-host.test.tsx",
    "packages/ui/test/focused-terminal-initial-text.test.tsx",
    "packages/ui/test/p5-slice-scope.test.tsx",
    "packages/ui/src/components/topology/TopologyTreeView.tsx",
    "packages/ui/src/components/workflow/WorkflowsPage.tsx",
    "packages/ui/test/activity-feed.test.tsx",
    "packages/ui/test/focused-terminal-size.test.tsx",
    "packages/ui/test/package-list.test.tsx",
    "packages/ui/test/use-activity-feed-attention-invalidation.test.tsx",
    "packages/ui/src/components/markdown/SyntaxHighlight.tsx",
  ];
  for (const relPath of slice_workspaces_oi4t_23_54_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.54 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_55_files = [
    "packages/ui/src/components/lab/ProjectGraphicsPreview.tsx",
    "packages/ui/test/activity-elite.test.ts",
    "packages/ui/test/mh2-host-level.test.tsx",
    "packages/ui/test/package-install-flow.test.tsx",
    "packages/ui/test/tone-text-ink-contrast.test.ts",
    "packages/ui/test/twin-a11y-report.test.ts",
    "packages/ui/src/components/project/ProofTab.tsx",
    "packages/ui/src/components/workflow/WorkflowInstancePage.tsx",
    "packages/ui/src/lib/hybrid-layout.ts",
    "packages/ui/test/on-tone-ink-contrast.test.ts",
    "packages/ui/test/p5-3-topology-event-hub.test.tsx",
    "packages/ui/test/rig-events.test.tsx",
    "packages/ui/src/components/LiveNodeDetails.tsx",
    "packages/ui/test/daemon-health-terminal.test.tsx",
    "packages/ui/test/helpers/token-contrast.ts",
    "packages/ui/test/ui-fetch-no-token.test.ts",
    "packages/ui/twin/capture/a11y-scan.ts",
    "packages/ui/src/components/review/SliceReviewTab.tsx",
    "packages/ui/src/components/terminal/FocusedTerminal.tsx",
    "packages/ui/src/components/topology/HostMultiRigGraph.tsx",
    "packages/ui/src/components/topology/topology-overlay-context.tsx",
    "packages/ui/src/components/workflow/WorkflowTopologyGraph.tsx",
    "packages/ui/src/hooks/useFiles.ts",
    "packages/ui/src/hooks/useNodePreview.ts",
    "packages/ui/src/hooks/usePluginFiles.ts",
    "packages/ui/src/hooks/useReview.ts",
    "packages/ui/src/hooks/useSkillFiles.ts",
    "packages/ui/src/hooks/useSlices.ts",
    "packages/ui/src/lib/story-graph-model.ts",
    "packages/ui/test/a11y-baseline.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_55_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.55 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_146_files = [
    "packages/ui/test/attention-feed.test.ts",
    "packages/ui/test/bundle-inspector.test.tsx",
    "packages/ui/test/node-selection-migration.test.tsx",
    "packages/ui/test/p5-topology-terminal.test.tsx",
    "packages/ui/test/review-actions-and-evidence-containment.test.tsx",
    "packages/ui/test/rig-status-launch-control.test.tsx",
    "packages/ui/test/use-scope-markdown.test.tsx",
    "packages/ui/test/use-slice-timeline-markdown.test.tsx",
    "packages/ui/test/verb-actions-one-click.test.tsx",
    "packages/ui/test/workflow-render-parity.test.tsx",
    "packages/ui/test/workflow-topology-graph.test.tsx",
    "packages/ui/twin/capture/a11y-baseline.ts",
    "packages/ui/twin/capture/a11y-report.ts",
    "packages/ui/src/components/project/SteeringTab.tsx",
    "packages/ui/src/components/project/StoryGraph.tsx",
    "packages/ui/src/components/project/WorkspacePortfolioPanel.tsx",
    "packages/ui/src/components/slices/tabs/TimelineTab.tsx",
    "packages/ui/src/components/topology/TerminalLauncher.tsx",
    "packages/ui/src/hooks/useNodeDetail.ts",
    "packages/ui/src/hooks/usePlugins.ts",
    "packages/ui/src/hooks/useSpecReview.ts",
    "packages/ui/src/hooks/useSteering.ts",
    "packages/ui/src/hooks/useWorkflow.ts",
    "packages/ui/test/app-shell.test.tsx",
    "packages/ui/test/artifacts-navigator.test.tsx",
    "packages/ui/test/contrast-fixes.test.ts",
    "packages/ui/test/damaged-row-drawer.test.tsx",
    "packages/ui/test/design-compliance.test.tsx",
    "packages/ui/test/foryou-bare-approve-chat.test.tsx",
    "packages/ui/test/markdown-viewer.test.tsx",
  ];
  for (const relPath of slice_workspaces_oi4t_23_146_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.146 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_147_files = [
    "packages/ui/test/nested-interactive.test.tsx",
    "packages/ui/test/p5-3-topology-activity.test.ts",
    "packages/ui/test/p5-mission-discovery.test.tsx",
    "packages/ui/test/p5-subscription-toggle.test.tsx",
    "packages/ui/test/proof-tab.test.tsx",
    "packages/ui/test/rig-agents-page.test.tsx",
    "packages/ui/test/snapshot-panel.test.tsx",
    "packages/ui/test/static-terminal-plate.test.tsx",
    "packages/ui/test/tailwind-foundation.test.tsx",
    "packages/ui/test/twin-fetch-stub-coverage.test.ts",
    "packages/ui/test/verb-actions-optimistic-error.test.tsx",
    "packages/ui/twin/capture/owned-chrome.ts",
    "packages/ui/src/components/BundleInstallFlow.tsx",
    "packages/ui/src/components/SpecTopologyPreview.tsx",
    "packages/ui/src/components/agent-images/ForkNowAction.tsx",
    "packages/ui/src/components/progress/priority-rail-rule.ts",
    "packages/ui/src/components/project/MissionProgressHeatmap.tsx",
    "packages/ui/src/components/project/ProjectTreeView.tsx",
    "packages/ui/src/components/project/ScopePages.tsx",
    "packages/ui/src/components/review/AgentsBandView.tsx",
    "packages/ui/src/components/slices/tabs/TopologyTab.tsx",
    "packages/ui/src/components/topology/ScopePages.tsx",
    "packages/ui/src/hooks/useAgentImageLibrary.ts",
    "packages/ui/src/hooks/useContextPackLibrary.ts",
    "packages/ui/src/hooks/useDismissedSeqs.ts",
    "packages/ui/src/hooks/useMission.ts",
    "packages/ui/src/hooks/useMissionDiscovery.ts",
    "packages/ui/src/hooks/useMissionStatuses.ts",
    "packages/ui/src/hooks/useNodeInventory.ts",
    "packages/ui/src/hooks/useRigStatus.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_147_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.147 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_148_files = [
    "packages/ui/src/hooks/useScopeAudit.ts",
    "packages/ui/src/hooks/useSpecLibrary.ts",
    "packages/ui/test/damaged-row-display.test.tsx",
    "packages/ui/test/explorer-mobile-zindex-layering.test.tsx",
    "packages/ui/test/file-link.test.tsx",
    "packages/ui/test/fileviewer-resolvable-target.test.tsx",
    "packages/ui/test/fleet-band.test.tsx",
    "packages/ui/test/graph-layout.test.ts",
    "packages/ui/test/host-config-card.test.tsx",
    "packages/ui/test/import-flow.test.tsx",
    "packages/ui/test/lab-project-graphics-region.test.tsx",
    "packages/ui/test/level-control.test.tsx",
    "packages/ui/test/live-node-details.test.tsx",
    "packages/ui/test/owned-chrome-reaper.test.ts",
    "packages/ui/test/p5-1-pod-name-truncation.test.ts",
    "packages/ui/test/p5-ship-gate-bounce.test.tsx",
    "packages/ui/test/review-approve-scope-path.test.tsx",
    "packages/ui/test/rig-chat-panel.test.tsx",
    "packages/ui/test/rig-spec-display-agent-ref.test.tsx",
    "packages/ui/test/scopepages-progress-remote-gate.test.tsx",
    "packages/ui/test/steeringtab-brief-state-copy.test.tsx",
    "packages/ui/test/story-graph.test.tsx",
    "packages/ui/test/terminal-styling-polish.test.tsx",
    "packages/ui/test/topology-archive-section.test.tsx",
    "packages/ui/test/topology-graph-collapse.test.ts",
    "packages/ui/test/topology-perf-table-large-n.test.tsx",
    "packages/ui/test/use-needs-input-seats.test.tsx",
    "packages/ui/test/verb-actions-remote-host.test.tsx",
    "packages/ui/test/workspace-portfolio.test.tsx",
    "packages/ui/test/z4-damaged-display.test.tsx",
  ];
  for (const relPath of slice_workspaces_oi4t_23_148_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.148 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_149_files = [
    "packages/ui/twin/fixtures-coverage.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_149_files) {
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.149 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
  }
  for (const relPath of NO_NON_NULL_ASSERTION_FILES) {
    const absPath = join(ROOT, relPath);
    assert.ok(existsSync(absPath), `cohort file must exist on disk: ${relPath}`);
    const cfg = await eslint.calculateConfigForFile(absPath);
    assert.equal(severity(cfg.rules[rule]), 2, `${rule} must be enabled at error on cohort file ${relPath}`);
  }
  const samplePath = join(ROOT, NO_NON_NULL_ASSERTION_FILES[0]);
  const original = readFileSync(samplePath, "utf8");
  const [result] = await eslint.lintText(
    `${original}\nconst oi4tMaybe: string | undefined = undefined;\nexport const oi4tBang: string = oi4tMaybe!;\n`,
    { filePath: samplePath },
  );
  assert.ok(
    result.messages.some((m) => m.ruleId === rule),
    `${rule} control must fire on a non-null assertion in ${NO_NON_NULL_ASSERTION_FILES[0]} (got: ${result.messages.map((m) => m.ruleId).join(", ")})`,
  );
});

test("every file goes to exactly one group, by folder, the rest to `rest`; a group with no files is not run", () => {
  const files = ["packages/daemon/src/a.ts", "packages/daemon/test/b.test.ts", "packages/daemon/scripts/c.mjs",
    "packages/cli/src/d.ts", "packages/tui/src/e.ts", "packages/cli-extra/f.ts", "scripts/g.mjs"];
  const runs = groupRuns(files, ["--max-warnings", "0"]);
  const filesOf = (run) => run.args.slice(run.args.indexOf("--") + 1);
  for (const run of runs) assert.deepEqual(run.args.slice(0, 3), ["--max-warnings", "0", "--"]);
  assert.deepEqual(Object.fromEntries(runs.map((r) => [r.name, filesOf(r)])), {
    "daemon-src": ["packages/daemon/src/a.ts"],
    "daemon-test": ["packages/daemon/test/b.test.ts"],
    cli: ["packages/cli/src/d.ts"],
    tui: ["packages/tui/src/e.ts"],
    rest: ["packages/daemon/scripts/c.mjs", "packages/cli-extra/f.ts", "scripts/g.mjs"],   // cli-extra is not in packages/cli/
  });
  assert.deepEqual(runs.flatMap(filesOf).sort(), [...files].sort());
  assert.ok(GROUPS.some((g) => g.name === "ui") && !runs.some((r) => r.name === "ui"), "control: ui has no file here and is not run");
});

test("the linted files are the ones git sees: an untracked new file is in, git-ignored build output is out", () => {
  const repo = mkdtempSync(join(tmpdir(), "wwb-lintable-"));
  try {
    const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { env: hermeticGitEnv(), cwd: repo });
    git("init", "-q");
    writeFileSync(join(repo, ".gitignore"), "dist/\n");
    for (const [path, text] of [["src/a.ts", "x"], ["src/new.mjs", "x"], ["dist/out.js", "x"], ["notes.md", "x"]]) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
    git("add", "src/a.ts", ".gitignore");
    assert.deepEqual(lintableFiles(repo), ["src/a.ts", "src/new.mjs"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("every group run fails on a warning, and only --prune lets ESLint change the record", () => {
  assert.deepEqual(eslintExtraArgs(false), ["--max-warnings", "0", "--no-warn-ignored"]);
  assert.deepEqual(eslintExtraArgs(true), ["--max-warnings", "0", "--no-warn-ignored", "--prune-suppressions"]);
});

test("a record entry for a missing file is stale; per-rule totals add up", () => {
  const record = { "a.ts": { r1: { count: 2 }, r2: { count: 1 } }, "gone.ts": { r1: { count: 3 } } };
  assert.deepEqual(staleEntries(record, "/root", (p) => p === "/root/a.ts"), ["gone.ts"]);
  assert.deepEqual(ruleTotals(record), { r1: 5, r2: 1 });
});

test("the committed debt record is cleared (empty) and names only files that exist", () => {
  const record = JSON.parse(readFileSync(join(ROOT, SUPPRESSIONS_FILE), "utf8"));
  assert.deepEqual(record, {});
  assert.deepEqual(staleEntries(record, ROOT), []);
});

test("the record may only fall: any count above the base's, and any file or rule the base lacks, is a raise", () => {
  const base = { "a.ts": { r1: { count: 2 }, r2: { count: 1 } }, "b.ts": { r1: { count: 3 } } };
  assert.deepEqual(recordRaises(base, base), [], "control: the same record raises nothing");
  // Lowered, dropped (rule and file) and equal entries are not raises.
  assert.deepEqual(recordRaises(base, { "a.ts": { r1: { count: 1 } } }), []);
  assert.deepEqual(recordRaises(base, {
    "a.ts": { r1: { count: 3 }, r2: { count: 1 }, r3: { count: 1 } },
    "b.ts": { r1: { count: 3 } },
    "c.ts": { r1: { count: 1 } },
  }), [
    { file: "a.ts", rule: "r1", base: 2, now: 3 },
    { file: "a.ts", rule: "r3", base: null, now: 1 },
    { file: "c.ts", rule: "r1", base: null, now: 1 },
  ]);
});

test("a rename carries its old entries: equal or lower passes, any rise, new rule, or non-rename key is still a raise", () => {
  const base = { "src/a.ts": { r1: { count: 2 }, r2: { count: 1 } } };
  const moved = { "src/sub/a.ts": { r1: { count: 2 }, r2: { count: 1 } } };
  assert.deepEqual(recordRaises(base, moved, { "src/sub/a.ts": "src/a.ts" }), [], "a pure rename raises nothing");
  assert.equal(recordRaises(base, moved, {}).length, 2, "control: with no rename map the same move is two raises");
  assert.deepEqual(recordRaises(base, { "src/sub/a.ts": { r1: { count: 1 } } }, { "src/sub/a.ts": "src/a.ts" }), []);
  assert.deepEqual(recordRaises(base, { "src/sub/a.ts": { r1: { count: 3 }, r2: { count: 1 } } }, { "src/sub/a.ts": "src/a.ts" }),
    [{ file: "src/sub/a.ts", rule: "r1", base: 2, now: 3 }], "a rename that raises a count is a raise");
  assert.deepEqual(recordRaises(base, { "src/sub/a.ts": { r1: { count: 2 }, r9: { count: 1 } } }, { "src/sub/a.ts": "src/a.ts" }),
    [{ file: "src/sub/a.ts", rule: "r9", base: null, now: 1 }], "a rename that adds a rule is a raise");
  assert.deepEqual(recordRaises(base, { "src/other.ts": { r1: { count: 2 } } }, { "src/sub/a.ts": "src/a.ts" }),
    [{ file: "src/other.ts", rule: "r1", base: null, now: 2 }], "a key that is not the renamed file gets no credit");
  // A copy: the old path is still in the record, so the new key gets no credit for the same entry.
  assert.equal(recordRaises(base, { ...base, ...moved }, { "src/sub/a.ts": "src/a.ts" }).length, 2, "a copy is not a rename");
});

test("renamedSince reads git's renames between the merge base and the working tree; checkRecord uses them", () => {
  const repo = mkdtempSync(join(tmpdir(), "wwb-rename-"));
  try {
    const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args],
      { env: hermeticGitEnv(), cwd: repo, encoding: "utf8" });
    const write = (path, text) => {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    };
    const body = Array.from({ length: 12 }, (_, i) => `line ${i}\n`).join("");
    const recorded = { "src/a.ts": { "no-floating-promises": { count: 2 } } };
    git("init", "-q", "-b", "trunk");
    write("src/a.ts", body); write("scripts/lint-eslint.mjs", "x\n"); write(SUPPRESSIONS_FILE, JSON.stringify(recorded));
    git("add", "."); git("commit", "-q", "-m", "the linter and a recorded file");
    git("branch", "release-1");
    git("checkout", "-q", "-b", "unit");
    const rawGit = (args) => execFileSync("git", args, { env: hermeticGitEnv(), cwd: repo, encoding: "utf8" });
    const run = (record) => checkRecord(repo, record, [], {});
    assert.deepEqual(renamedSince(rawGit, git("merge-base", "release-1", "HEAD").trim()), {}, "control: no rename yet");
    // The move: a pure rename, staged and not committed, with its record key renamed and its count unchanged.
    mkdirSync(join(repo, "src/sub"), { recursive: true });
    git("mv", "src/a.ts", "src/sub/a.ts");
    const mb = git("merge-base", "release-1", "HEAD").trim();
    assert.deepEqual(renamedSince(rawGit, mb), { "src/sub/a.ts": "src/a.ts" });
    const moved = { "src/sub/a.ts": { "no-floating-promises": { count: 2 } } };
    const passed = run(moved);
    assert.equal(passed.code, 0);
    assert.match(passed.lines[0], /1 renamed file compared with its old path/);
    assert.equal(run({ "src/sub/a.ts": { "no-floating-promises": { count: 1 } } }).code, 0, "a lower count after the move passes");
    const raisedMove = run({ "src/sub/a.ts": { "no-floating-promises": { count: 3 } } });
    assert.equal(raisedMove.code, 1, "a rename that raises a count fails");
    assert.match(raisedMove.lines.join("\n"), /src\/sub\/a\.ts {2}no-floating-promises {2}2 -> 3/);
    assert.equal(run({ "src/sub/a.ts": { "no-floating-promises": { count: 2 }, "no-unused-vars": { count: 1 } } }).code, 1, "a new rule on the renamed file fails");
    assert.equal(run({ "src/sub/a.ts": { "no-floating-promises": { count: 2 } }, "src/new.ts": { "no-floating-promises": { count: 1 } } }).code, 1, "a new key that is not a rename fails");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the base is --base, else the environment variable, else the highest release-<N>, else origin/main", () => {
  const branches = ["main", "release-3", "release-10", "release-7", "release-5-pre-rebase", "workspaces-wwb/linter"];
  assert.equal(integrationBranch(branches), "release-10", "by number, not by name: release-10 is above release-7");
  assert.equal(integrationBranch(["main", "release-5-pre-rebase"]), "origin/main");
  assert.equal(baseRef([], {}, branches), "release-10");
  assert.equal(baseRef([], { [BASE_ENV]: "abc123" }, branches), "abc123");
  assert.equal(baseRef(["--base", "def456"], { [BASE_ENV]: "abc123" }, branches), "def456");
  assert.throws(() => baseRef(["--base"], {}, branches), /--base needs a ref/);
  assert.throws(() => baseRef(["--base", "--prune"], {}, branches), /--base needs a ref/);
});

test("a change that adds a finding and raises its record entry fails against the record committed at the merge base", () => {
  const repo = mkdtempSync(join(tmpdir(), "wwb-base-"));
  try {
    const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args],
      { env: hermeticGitEnv(), cwd: repo, encoding: "utf8" });
    const write = (path, text) => {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    };
    const recorded = { "src/a.ts": { "no-floating-promises": { count: 1 } } };
    git("init", "-q", "-b", "trunk");
    write("src/a.ts", "x\n");
    git("add", "."); git("commit", "-q", "-m", "before the linter");
    const preLinter = git("rev-parse", "HEAD").trim();
    write("scripts/lint-eslint.mjs", "x\n"); write(SUPPRESSIONS_FILE, JSON.stringify(recorded));
    git("add", "."); git("commit", "-q", "-m", "the linter");
    git("branch", "release-1");
    git("checkout", "-q", "-b", "unit");
    // The paired change: a new finding in src/a.ts, and its entry raised to match, committed together.
    const raised = { "src/a.ts": { "no-floating-promises": { count: 2 } } };
    write("src/a.ts", "x\ny\n"); write(SUPPRESSIONS_FILE, JSON.stringify(raised));
    git("add", "."); git("commit", "-q", "-m", "a finding and a raised record");
    // The integration branch moves on after the unit was cut: the merge base, not its tip, is the base.
    git("checkout", "-q", "release-1");
    write(SUPPRESSIONS_FILE, JSON.stringify({ "src/a.ts": { "no-floating-promises": { count: 5 } } }));
    git("commit", "-q", "-am", "the integration branch moves"); git("checkout", "-q", "unit");

    const failed = checkRecord(repo, raised, [], {});
    assert.equal(failed.code, 1);
    assert.match(failed.lines.join("\n"), /src\/a\.ts {2}no-floating-promises {2}1 -> 2/);
    assert.equal(checkRecord(repo, recorded, [], {}).code, 0, "control: the base's own record passes");
    assert.equal(checkRecord(repo, {}, [], {}).code, 0, "a record that fell passes");
    // A base that predates the linter has no record: the range adds it.
    const introduced = checkRecord(repo, raised, ["--base", preLinter], {});
    assert.equal(introduced.code, 0);
    assert.match(introduced.lines[0], /predates the linter/);
    // No base, or a base with the linter and no record, refuses the run (exit 2): never skipped.
    assert.equal(checkRecord(repo, raised, ["--base", "no-such-ref"], {}).code, 2);
    assert.equal(checkRecord(repo, raised, [], { [BASE_ENV]: "no-such-ref" }).code, 2);
    git("branch", "-q", "-D", "release-1");
    assert.equal(checkRecord(repo, raised, [], {}).code, 2, "no release branch and no origin/main");
    git("checkout", "-q", "-b", "broken", preLinter);
    write("scripts/lint-eslint.mjs", "x\n"); git("add", "."); git("commit", "-q", "-m", "linter without a record");
    // HEAD on that commit, so the merge base is the commit itself.
    const refused = checkRecord(repo, raised, ["--base", "broken"], {});
    assert.equal(refused.code, 2);
    assert.match(refused.lines[0], /has scripts\/lint-eslint\.mjs but no eslint-suppressions\.json/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the run stops on a raised record (exit 1) and on no base (exit 2) before ESLint starts", () => {
  const repo = mkdtempSync(join(tmpdir(), "wwb-run-"));
  try {
    const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args],
      { env: hermeticGitEnv(), cwd: repo, encoding: "utf8" });
    mkdirSync(join(repo, "scripts"));
    writeFileSync(join(repo, "scripts", "lint-eslint.mjs"), readFileSync(join(ROOT, "scripts", "lint-eslint.mjs")));
    writeFileSync(join(repo, "src.ts"), "x\n");
    const record = (count) => writeFileSync(join(repo, SUPPRESSIONS_FILE), JSON.stringify({ "src.ts": { "no-empty": { count } } }));
    record(1);
    git("init", "-q", "-b", "release-1"); git("add", "."); git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "unit");
    record(2);
    // No eslint is installed here: a run that gets past the record check fails to resolve it (and an uncaught throw also
    // exits 1), so each stop is checked by its message as well as its exit.
    const pastTheCheck = /Cannot find module 'eslint\/package\.json'/;
    const run = (...args) => spawnSync(process.execPath, ["scripts/lint-eslint.mjs", ...args], { cwd: repo, encoding: "utf8" });
    const raised = run();
    assert.equal(raised.status, 1, raised.stderr);
    assert.match(raised.stderr, /rises above the base release-1/);
    assert.doesNotMatch(raised.stderr, pastTheCheck);
    const refused = run("--base", "no-such-ref");
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, /REFUSED: no base/);
    assert.doesNotMatch(refused.stderr, pastTheCheck);
    record(1);
    const passed = run();
    assert.match(passed.stderr, pastTheCheck, "control: past the check, the copy has no eslint to run");
    assert.match(passed.stdout, /holds no count above the base release-1/);
    assert.doesNotMatch(passed.stderr, /rises above|REFUSED/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("groups start largest first while their peaks fit the cap; a group over the cap runs alone; cap 0 is one at a time", () => {
  const run = (name, peakGb) => ({ name, peakGb });
  const [a, b, c, d] = [run("a", 6), run("b", 3), run("c", 2.5), run("d", 1)];
  assert.equal(nextToStart([b, a, c], [], 12), a, "largest first");
  assert.equal(nextToStart([b, c, d], [a], 12), b, "6 + 3 fits 12");
  assert.equal(nextToStart([c, d], [a, b], 10), d, "6 + 3 + 2.5 is over 10, 6 + 3 + 1 is not");
  assert.equal(nextToStart([c], [a, b], 10), undefined, "nothing fits: wait");
  assert.equal(nextToStart([run("huge", 20)], [], 12)?.name, "huge", "over the cap and nothing running: alone");
  assert.equal(nextToStart([run("huge", 20)], [d], 12), undefined, "over the cap beside a running group: wait");
  assert.equal(nextToStart([b, c], [a], 0), undefined, "cap 0: never two at once");
  assert.equal(nextToStart([b, c], [], 0), b, "cap 0: one at a time");
  assert.deepEqual(GROUPS.map((g) => typeof g.peakGb), GROUPS.map(() => "number"));
  assert.deepEqual(groupRuns(["packages/daemon/test/x.test.ts", "scripts/y.mjs"]).map((r) => [r.name, r.peakGb]),
    [["daemon-test", 6], ["rest", REST_PEAK_GB]]);
});

/** `promise`, or a rejection after `ms`: a schedule that never starts a group, or loses one, would otherwise leave the row
 *  pending, and a test-level timeout cancels every later test in the file too. */
const within = (ms, promise) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms); })])
    .finally(() => clearTimeout(timer));
};

test("runWithinCap runs every group once, never above the cap, and returns each group's code", async () => {
  const runs = [6, 3, 3, 2.5, 1.5, 1].map((peakGb, i) => ({ name: `g${i}`, peakGb }));
  for (const cap of [0, 6, 10, 12, 100]) {
    let inUse = 0;
    let most = 0;
    let concurrent = 0;
    let mostConcurrent = 0;
    const started = [];
    const codes = await within(10_000, runWithinCap(runs, cap, (run) => {
      started.push(run.name);
      inUse += run.peakGb;
      concurrent += 1;
      most = Math.max(most, inUse);
      mostConcurrent = Math.max(mostConcurrent, concurrent);
      return new Promise((resolve) => setTimeout(() => { inUse -= run.peakGb; concurrent -= 1; resolve(run.name === "g3" ? 1 : 0); }, 5 + run.peakGb));
    }));
    assert.deepEqual([...started].sort(), runs.map((r) => r.name).sort(), `cap ${cap}: each group started once`);
    assert.ok(most <= Math.max(cap, 6), `cap ${cap}: ${most} GB at once`);
    if (cap === 0) assert.equal(mostConcurrent, 1, "cap 0 runs one at a time");
    if (cap === 100) assert.equal(mostConcurrent, runs.length, "control: a cap above the sum runs all at once");
    assert.deepEqual(codes, { g0: 0, g1: 0, g2: 0, g3: 1, g4: 0, g5: 0 });
  }
  await assert.rejects(within(10_000, runWithinCap(runs, 12, () => Promise.reject(new Error("spawn failed")))), /spawn failed/);
});

test("the memory cap is a positive number of GB from the environment, else the default", () => {
  assert.equal(memoryCapGb({}), DEFAULT_MEMORY_GB);
  assert.equal(memoryCapGb({ [MEMORY_ENV]: "20" }), 20);
  assert.equal(memoryCapGb({ [MEMORY_ENV]: "7.5" }), 7.5);
  for (const bad of ["0", "-3", "lots", ""]) assert.equal(memoryCapGb({ [MEMORY_ENV]: bad }), DEFAULT_MEMORY_GB, bad);
});

test("the cache key changes with any input byte, file, the Node version or a keyed variable, and with nothing else", () => {
  const files = { "a.ts": "x", "b.ts": "y" };
  const key = (fs, env = {}, node = "v22.0.0") => cacheKey("/r", Object.keys(fs), env, node, (f) => Buffer.from(fs[f]));
  const base = key(files);
  assert.equal(key({ "b.ts": "y", "a.ts": "x" }), base, "control: file order does not matter");
  assert.equal(key(files, { HOME: "/elsewhere", PATH: "/x" }), base, "control: an unrelated variable does not matter");
  assert.notEqual(key({ ...files, "a.ts": "x " }), base, "one byte");
  assert.notEqual(key({ ...files, "c.ts": "" }), base, "an added file, even empty");
  assert.notEqual(key({ "a.ts": "xy", "b.ts": "" }), key({ "a.ts": "x", "b.ts": "y" }), "bytes do not slide between files");
  assert.notEqual(key({ "ab.ts": "" }), key({ "a.ts": "b.ts" }), "a path is not confused with content");
  // Without the length prefix these two hash the same bytes: "file a.ts\0x\0file b.ts\0y\0".
  assert.notEqual(key({ "a.ts": "x\u0000file b.ts\u0000y" }), key({ "a.ts": "x", "b.ts": "y" }), "content holding a file boundary");
  assert.notEqual(key(files, {}, "v24.0.0"), base, "the Node version");
  for (const name of ["ESLINT_USE_FLAT_CONFIG", "TSESTREE_SINGLE_RUN", "TYPESCRIPT_ESLINT_PROJECT_SERVICE", "DEBUG"]) {
    assert.notEqual(key(files, { [name]: "1" }), base, name);
  }
});

test("the cache directory keeps only the current key, in the worktree's git directory, and deletes a file that does not parse", () => {
  const gitDir = mkdtempSync(join(tmpdir(), "k41-cache-"));
  try {
    const parent = join(gitDir, "openrig-lint-eslint-cache");
    mkdirSync(join(parent, "oldkey"), { recursive: true });
    writeFileSync(join(parent, "oldkey", "cli.json"), "{}");
    mkdirSync(join(parent, "newkey"), { recursive: true });
    writeFileSync(join(parent, "newkey", "cli.json"), '{"ok":true}');
    writeFileSync(join(parent, "newkey", "ui.json"), '{"cut off');
    const dir = prepareCache(gitDir, "newkey");
    assert.equal(dir, join(parent, "newkey"));
    assert.deepEqual(readdirSync(parent), ["newkey"], "the other key is gone");
    assert.deepEqual(readdirSync(dir), ["cli.json"], "the partial file is gone, the whole one kept");
    assert.equal(prepareCache(gitDir, "third"), join(parent, "third"));
    assert.deepEqual(readdirSync(parent), ["third"]);
  } finally {
    rmSync(gitDir, { recursive: true, force: true });
  }
});

test("the cache input also holds every tsconfig, the lockfile, the record and the dist type declarations", () => {
  const repo = mkdtempSync(join(tmpdir(), "k41-inputs-"));
  try {
    const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { env: hermeticGitEnv(), cwd: repo });
    git("init", "-q");
    writeFileSync(join(repo, ".gitignore"), "dist/\nnode_modules/\n");
    for (const path of ["tsconfig.json", "packages/a/tsconfig.test.json", "packages/a/dist/x.d.ts", "packages/a/dist/deep/y.d.ts",
      "packages/a/dist/x.js", "package-lock.json", SUPPRESSIONS_FILE, "node_modules/z/tsconfig.json", "packages/a/src/k.ts"]) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), "x");
    }
    assert.deepEqual(extraInputs(repo), [SUPPRESSIONS_FILE, "package-lock.json", "packages/a/dist/deep/y.d.ts", "packages/a/dist/x.d.ts",
      "packages/a/tsconfig.test.json", "tsconfig.json"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("--prune runs one group at a time with no cache; --no-cache lints afresh; a check uses the cache and the cap", () => {
  assert.deepEqual(runPlan([], {}), { prune: false, useCache: true, capGb: DEFAULT_MEMORY_GB, daemonTestShards: DEFAULT_DAEMON_TEST_SHARDS });
  assert.deepEqual(runPlan([], { [MEMORY_ENV]: "20" }), { prune: false, useCache: true, capGb: 20, daemonTestShards: WIDE_CAP_DAEMON_TEST_SHARDS });
  assert.deepEqual(runPlan([], { [MEMORY_ENV]: "20", [DAEMON_TEST_SHARDS_ENV]: "4" }), { prune: false, useCache: true, capGb: 20, daemonTestShards: 4 });
  assert.deepEqual(runPlan(["--no-cache"], {}), { prune: false, useCache: false, capGb: DEFAULT_MEMORY_GB, daemonTestShards: DEFAULT_DAEMON_TEST_SHARDS });
  assert.deepEqual(runPlan(["--prune"], { [MEMORY_ENV]: "20", [DAEMON_TEST_SHARDS_ENV]: "4" }), { prune: true, useCache: false, capGb: 0, daemonTestShards: 1 });
  assert.deepEqual(runPlan(["--base", "x", "--prune"], {}), { prune: true, useCache: false, capGb: 0, daemonTestShards: 1 });
});

test("daemon-test sharding splits large file sets into exact disjoint shards and preserves small sets", () => {
  assert.equal(daemonTestShardsCount({}, 12), DEFAULT_DAEMON_TEST_SHARDS);
  assert.equal(daemonTestShardsCount({}, 24), WIDE_CAP_DAEMON_TEST_SHARDS);
  assert.equal(daemonTestShardsCount({ [DAEMON_TEST_SHARDS_ENV]: "4" }, 12), 4);
  for (const bad of ["0", "-2", "99", "abc", "2.5"]) {
    assert.equal(daemonTestShardsCount({ [DAEMON_TEST_SHARDS_ENV]: bad }, 12), DEFAULT_DAEMON_TEST_SHARDS, bad);
  }
  const small = Array.from({ length: 10 }, (_, i) => `packages/daemon/test/f${i}.test.ts`);
  assert.deepEqual(groupRuns(small, [], { daemonTestShards: 3 }).map((r) => r.name), ["daemon-test"]);

  const large = Array.from({ length: DAEMON_TEST_SHARD_MIN_FILES + 5 }, (_, i) => `packages/daemon/test/f${String(i).padStart(4, "0")}.test.ts`);
  const sharded = groupRuns(large, ["--max-warnings", "0"], { daemonTestShards: 3 });
  assert.deepEqual(sharded.map((r) => r.name), ["daemon-test-1", "daemon-test-2", "daemon-test-3"]);
  const filesOf = (r) => r.args.slice(r.args.indexOf("--") + 1);
  const union = sharded.flatMap(filesOf);
  assert.equal(new Set(union).size, union.length, "no file may appear in two shards");
  assert.deepEqual([...union].sort(), [...large].sort(), "union of shards must equal all daemon-test files");
  assert.deepEqual(shardFiles(["a", "b", "c", "d", "e"], 2), [["a", "c", "e"], ["b", "d"]]);
});

test("a run that was killed, could not start or exited non-zero is never read as a pass", () => {
  assert.equal(exitOf({ status: 0, signal: null }), 0);
  assert.equal(exitOf({ status: 2, signal: null }), 2);
  assert.equal(exitOf({ status: null, signal: "SIGKILL" }), 1);
  assert.equal(exitOf({ status: null, signal: null, error: new Error("ENOENT") }), 1);
});

test("oi4t.23.95+: no-unnecessary-template-expression is enabled at error on cohort files, off on JS, and detects a violation", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const ruleName = "@typescript-eslint/no-unnecessary-template-expression";
  const javascript = await eslint.calculateConfigForFile(join(ROOT, "scripts/lint-eslint.mjs"));
  assert.ok(javascript.rules[ruleName] === undefined || OFF.has(severity(javascript.rules[ruleName])), `${ruleName} must stay off JavaScript`);
  assert.ok(NO_UNNECESSARY_TEMPLATE_EXPRESSION_FILES.length >= 35);
  const slice_workspaces_oi4t_23_95_files = [
    "packages/daemon/test/rig-body-guard-repl.test.ts",
    "packages/daemon/test/rig-body-guard.test.ts",
    "packages/cli/test/project-worker-entry.test.ts",
    "packages/cli/test/refusal-hint-verbs-census.test.ts",
    "packages/daemon/src/domain/rigspec-schema.ts",
    "packages/daemon/test/claude-agents-listing.test.ts",
    "packages/daemon/test/claude-launch-guard-census.test.ts",
    "packages/daemon/test/up-route.test.ts",
    "packages/cli/src/commands/plugin.ts",
    "packages/cli/src/commands/ps.ts",
    "packages/cli/src/fresh-seat-accept.ts",
    "packages/daemon/src/adapters/codex-runtime-adapter.ts",
    "packages/daemon/src/domain/model-divergence/model-divergence-monitor.ts",
    "packages/daemon/src/domain/provider/codex/codex-hook-trust.ts",
    "packages/daemon/src/domain/restore-check-service.ts",
    "packages/daemon/test/bundle-ports-contract.test.ts",
    "packages/daemon/test/bundle-preconditions.test.ts",
    "packages/daemon/test/codex-mcp-servers-launch.test.ts",
    "packages/daemon/test/hc-private-core-start-budget-census.test.ts",
    "packages/daemon/test/hc-private-core.ts",
    "packages/daemon/test/hc-runtime-requirements.test.ts",
    "packages/daemon/test/helpers/pi-runner-pane.ts",
    "packages/daemon/test/herdr-app-provider.real.test.ts",
    "packages/daemon/test/lifecycle-scenario-matrix.test.ts",
    "packages/daemon/test/node-launch-without-snapshot.test.ts",
    "packages/daemon/test/runner-hc-status.real.test.ts",
    "packages/daemon/test/runner-line-echo.real.test.ts",
    "packages/daemon/test/runner-pane-guard.real.test.ts",
    "packages/daemon/test/runner-title.real.test.ts",
    "packages/daemon/test/seat-apply-spec.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_95_files) {
    assert.ok(NO_UNNECESSARY_TEMPLATE_EXPRESSION_FILES.includes(relPath), `workspaces-oi4t.23.95 file missing from NO_UNNECESSARY_TEMPLATE_EXPRESSION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_225_files = [
    "packages/daemon/test/seat-gate-crash.real.test.ts",
    "packages/daemon/test/seat-hc-status.real.test.ts",
    "packages/daemon/test/seat-malformed-context-cli.integration.test.ts",
    "packages/daemon/test/session-records-wiring.test.ts",
    "packages/daemon/test/watchdog-auto-registration.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_225_files) {
    assert.ok(NO_UNNECESSARY_TEMPLATE_EXPRESSION_FILES.includes(relPath), `workspaces-oi4t.23.225 file missing from NO_UNNECESSARY_TEMPLATE_EXPRESSION_FILES: ${relPath}`);
  }
  for (const rel of NO_UNNECESSARY_TEMPLATE_EXPRESSION_FILES) {
    const cfg = await eslint.calculateConfigForFile(join(ROOT, rel));
    assert.equal(severity(cfg.rules[ruleName]), 2, `${ruleName} must be enabled at error on ${rel}`);
  }
  const probeFile = join(ROOT, NO_UNNECESSARY_TEMPLATE_EXPRESSION_FILES[0]);
  const original = readFileSync(probeFile, "utf8");
  const [result] = await eslint.lintText(
    `${original}\nexport const oi4tNteProbe = \`\${"a"}\`;\n`,
    { filePath: probeFile },
  );
  assert.ok(
    result.messages.some((m) => m.ruleId === ruleName),
    `${ruleName} control must fire on redundant string literal inside template expression`,
  );
});

test("oi4t.23.96+: no-unnecessary-type-arguments is enabled at error on cohort files, off on JS, and detects a violation", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const ruleName = "@typescript-eslint/no-unnecessary-type-arguments";
  const javascript = await eslint.calculateConfigForFile(join(ROOT, "scripts/lint-eslint.mjs"));
  assert.ok(javascript.rules[ruleName] === undefined || OFF.has(severity(javascript.rules[ruleName])), `${ruleName} must stay off JavaScript`);
  assert.ok(NO_UNNECESSARY_TYPE_ARGUMENTS_FILES.length >= 71);
  const slice_workspaces_oi4t_23_96_files = [
    "packages/cli/src/commands/queue.ts",
    "packages/ui/src/hooks/mutations.ts",
    "packages/cli/src/commands/workflow.ts",
    "packages/cli/src/commands/project.ts",
    "packages/cli/src/commands/watchdog.ts",
    "packages/ui/src/hooks/useFiles.ts",
    "packages/ui/src/hooks/useHosts.ts",
    "packages/ui/src/hooks/usePackageDetail.ts",
    "packages/ui/src/hooks/useReview.ts",
    "packages/ui/src/hooks/useSettings.ts",
    "packages/ui/src/hooks/useSlices.ts",
    "packages/ui/src/hooks/useSteering.ts",
    "packages/ui/src/hooks/useWorkflow.ts",
    "packages/cli/src/commands/stream.ts",
    "packages/cli/src/commands/view.ts",
    "packages/ui/src/hooks/useAgentImageLibrary.ts",
    "packages/ui/src/hooks/useContextPackLibrary.ts",
    "packages/ui/src/hooks/usePlugins.ts",
    "packages/ui/src/hooks/useSpecLibrary.ts",
    "packages/cli/src/commands/terminal.ts",
    "packages/cli/src/remote-host-ops.ts",
    "packages/cli/test/chatroom.test.ts",
    "packages/daemon/src/domain/stored-json.ts",
    "packages/ui/src/hooks/useBootstrap.ts",
    "packages/ui/src/hooks/useBundles.ts",
    "packages/ui/src/hooks/useNodePreview.ts",
    "packages/ui/src/hooks/usePluginFiles.ts",
    "packages/ui/src/hooks/useSkillFiles.ts",
    "packages/ui/src/hooks/useSpecReview.ts",
    "packages/cli/src/commands/down.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_96_files) {
    assert.ok(NO_UNNECESSARY_TYPE_ARGUMENTS_FILES.includes(relPath), `workspaces-oi4t.23.96 file missing from NO_UNNECESSARY_TYPE_ARGUMENTS_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_226_files = [
    "packages/cli/src/commands/launch.ts",
    "packages/cli/src/commands/ps.ts",
    "packages/cli/src/commands/status.ts",
    "packages/cli/src/mcp-server.ts",
    "packages/cli/src/worktree-seat-inventory.ts",
    "packages/cli/test/fixtures/refusal-hint-reference.ts",
    "packages/cli/test/ps-resources.test.ts",
    "packages/daemon/src/domain/gateway/slack/slack-subsystem.ts",
    "packages/daemon/src/domain/permission-policy/permission-posture.ts",
    "packages/daemon/test/agy-stale-cwd-culture.test.ts",
    "packages/ui/src/components/mission-control/hooks/useMissionControlAction.ts",
    "packages/ui/src/components/mission-control/hooks/useMissionControlAudit.ts",
    "packages/ui/src/components/mission-control/hooks/useMissionControlCliCapabilities.ts",
    "packages/ui/src/components/mission-control/hooks/useMissionControlDestinations.ts",
    "packages/ui/src/components/mission-control/hooks/useMissionControlView.ts",
    "packages/ui/src/hooks/useArchivedRigs.ts",
    "packages/ui/src/hooks/useAttentionItems.ts",
    "packages/ui/src/hooks/useContextFleet.ts",
    "packages/ui/src/hooks/useDaemonVersion.ts",
    "packages/ui/src/hooks/useFleet.ts",
    "packages/ui/src/hooks/useKernelStatus.ts",
    "packages/ui/src/hooks/useLaunchPlan.ts",
    "packages/ui/src/hooks/useLibrarySkills.ts",
    "packages/ui/src/hooks/useMission.ts",
    "packages/ui/src/hooks/useNeedsInputSeats.ts",
    "packages/ui/src/hooks/useNodeDetail.ts",
    "packages/ui/src/hooks/useNodeInventory.ts",
    "packages/ui/src/hooks/usePackages.ts",
    "packages/ui/src/hooks/useProgressTree.ts",
    "packages/ui/src/hooks/usePsEntries.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_226_files) {
    assert.ok(NO_UNNECESSARY_TYPE_ARGUMENTS_FILES.includes(relPath), `workspaces-oi4t.23.226 file missing from NO_UNNECESSARY_TYPE_ARGUMENTS_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_227_files = [
    "packages/ui/src/hooks/useReviewAgents.ts",
    "packages/ui/src/hooks/useRigChat.ts",
    "packages/ui/src/hooks/useRigEnv.ts",
    "packages/ui/src/hooks/useRigGraph.ts",
    "packages/ui/src/hooks/useRigStatus.ts",
    "packages/ui/src/hooks/useRigSummary.ts",
    "packages/ui/src/hooks/useScopeAudit.ts",
    "packages/ui/src/hooks/useSnapshots.ts",
    "packages/ui/src/hooks/useTerminalViews.ts",
    "packages/ui/src/hooks/useWorkspace.ts",
    "packages/ui/test/review-intent-markdown.test.tsx",
  ];
  for (const relPath of slice_workspaces_oi4t_23_227_files) {
    assert.ok(NO_UNNECESSARY_TYPE_ARGUMENTS_FILES.includes(relPath), `workspaces-oi4t.23.227 file missing from NO_UNNECESSARY_TYPE_ARGUMENTS_FILES: ${relPath}`);
  }
  for (const rel of NO_UNNECESSARY_TYPE_ARGUMENTS_FILES) {
    const cfg = await eslint.calculateConfigForFile(join(ROOT, rel));
    assert.equal(severity(cfg.rules[ruleName]), 2, `${ruleName} must be enabled at error on ${rel}`);
  }
  const probeFile = join(ROOT, NO_UNNECESSARY_TYPE_ARGUMENTS_FILES[0]);
  const original = readFileSync(probeFile, "utf8");
  const [result] = await eslint.lintText(
    `${original}\nfunction oi4tNtaHelper<T = string>(x: T): T { return x; }\nexport const oi4tNtaProbe = oi4tNtaHelper<string>("a");\n`,
    { filePath: probeFile },
  );
  assert.ok(
    result.messages.some((m) => m.ruleId === ruleName),
    `${ruleName} control must fire on redundant default type argument`,
  );
});

test("oi4t.23.97+: no-unnecessary-type-conversion is enabled at error on cohort files, off on JS, and detects a violation", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const ruleName = "@typescript-eslint/no-unnecessary-type-conversion";
  const javascript = await eslint.calculateConfigForFile(join(ROOT, "scripts/lint-eslint.mjs"));
  assert.ok(javascript.rules[ruleName] === undefined || OFF.has(severity(javascript.rules[ruleName])), `${ruleName} must stay off JavaScript`);
  assert.ok(NO_UNNECESSARY_TYPE_CONVERSION_FILES.length >= 112);
  const slice_workspaces_oi4t_23_97_files = [
    "packages/daemon/test/genz-activity-read-purity.test.ts",
    "packages/ui/test/mh2-host-level.test.tsx",
    "packages/cli/test/bundle.test.ts",
    "packages/cli/test/host.test.ts",
    "packages/daemon/src/domain/gateway/slack/message.ts",
    "packages/daemon/test/seat-handover-sources.test.ts",
    "packages/ui/test/rig-status-launch-control.test.tsx",
    "packages/ui/test/rig-agents-page.test.tsx",
    "packages/cli/test/cross-host-executor.test.ts",
    "packages/daemon/test/claude-compaction-enforcer.test.ts",
    "packages/daemon/test/router-stub.test.ts",
    "packages/ui/test/use-files-list-focus-refetch.test.tsx",
    "packages/cli/src/commands/gateway.ts",
    "packages/cli/test/queue-write-receipt.test.ts",
    "packages/daemon/src/adapters/node-worktree-removal-facts.ts",
    "packages/daemon/src/domain/gateway/slack/inbound.ts",
    "packages/daemon/test/relaunch-checks-restore.test.ts",
    "packages/daemon/test/restore-orchestrator.test.ts",
    "packages/ui/test/damaged-row-display.test.tsx",
    "packages/ui/test/foryou-bare-approve-chat.test.tsx",
    "packages/cli/src/commands/spec-source.ts",
    "packages/cli/src/commands/start.ts",
    "packages/cli/src/commands/up.ts",
    "packages/cli/src/http-fetch.ts",
    "packages/cli/test/send.test.ts",
    "packages/cli/test/whoami-host-hint.test.ts",
    "packages/cli/test/worktree-gc-self.test.ts",
    "packages/daemon/src/adapters/proof-source-watcher.ts",
    "packages/daemon/src/adapters/sqlite-workflow-instances.ts",
    "packages/daemon/src/domain/execution-view.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_97_files) {
    assert.ok(NO_UNNECESSARY_TYPE_CONVERSION_FILES.includes(relPath), `workspaces-oi4t.23.97 file missing from NO_UNNECESSARY_TYPE_CONVERSION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_228_files = [
    "packages/daemon/src/domain/gateway/slack/slack-api.ts",
    "packages/daemon/src/domain/gateway/slack/slack-delivery.ts",
    "packages/daemon/src/domain/view-projector.ts",
    "packages/daemon/test/bundle-carried-vendor-guard.test.ts",
    "packages/daemon/test/compaction-drain-readiness.test.ts",
    "packages/daemon/test/queue-transition-archive-write-port.test.ts",
    "packages/daemon/test/runtime-probe-bound.test.ts",
    "packages/daemon/test/seat-apply-spec.test.ts",
    "packages/daemon/test/session-records-bindings.test.ts",
    "packages/daemon/test/slack-echo-registration.test.ts",
    "packages/daemon/test/startup-wiring-pins.test.ts",
    "packages/daemon/test/workflow-route.test.ts",
    "packages/ui/test/use-scope-markdown-state.test.tsx",
    "packages/ui/test/use-scope-markdown.test.tsx",
    "packages/ui/test/use-slice-timeline-markdown.test.tsx",
    "packages/cli/src/commands/agent-image.ts",
    "packages/cli/src/commands/archive.ts",
    "packages/cli/src/commands/context.ts",
    "packages/cli/src/commands/launch.ts",
    "packages/cli/src/commands/plugin.ts",
    "packages/cli/src/commands/provider.ts",
    "packages/cli/src/commands/queue.ts",
    "packages/cli/src/shared-tui.ts",
    "packages/cli/src/worktree-sweep.ts",
    "packages/cli/test/archive.test.ts",
    "packages/cli/test/host-add-by-url.test.ts",
    "packages/cli/test/ob79-9-human-healthz-refusal.test.ts",
    "packages/cli/test/specs.test.ts",
    "packages/cli/test/whoami-bounded-peers.test.ts",
    "packages/daemon/src/adapters/hc-core-watch.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_228_files) {
    assert.ok(NO_UNNECESSARY_TYPE_CONVERSION_FILES.includes(relPath), `workspaces-oi4t.23.228 file missing from NO_UNNECESSARY_TYPE_CONVERSION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_229_files = [
    "packages/daemon/src/adapters/node-simctl.ts",
    "packages/daemon/src/adapters/sqlite-workflow-step-trails.ts",
    "packages/daemon/src/adapters/tmux.ts",
    "packages/daemon/src/domain/code-mode-exec/policy.ts",
    "packages/daemon/src/domain/gateway/slack/slack-subsystem.ts",
    "packages/daemon/src/domain/policies/artifact-pool-ready.ts",
    "packages/daemon/src/domain/policies/edge-artifact-required.ts",
    "packages/daemon/src/domain/profile-resolver.ts",
    "packages/daemon/src/domain/resume-identity.ts",
    "packages/daemon/src/domain/scope/scope-approve.ts",
    "packages/daemon/src/domain/seat-lifecycle-service.ts",
    "packages/daemon/src/domain/user-settings/settings-store.ts",
    "packages/daemon/src/domain/wake-resolver.ts",
    "packages/daemon/src/domain/workflow/workflow-reconciliation.ts",
    "packages/daemon/src/domain/workflow/workflow-validator.ts",
    "packages/daemon/test/agent-image-install-order.test.ts",
    "packages/daemon/test/bundle-create-author-tree.test.ts",
    "packages/daemon/test/claude-resume-rotation-recovery.test.ts",
    "packages/daemon/test/claude-resume-rotation-replacement.test.ts",
    "packages/daemon/test/claude-resume-rotation-restore.test.ts",
    "packages/daemon/test/context-monitor.test.ts",
    "packages/daemon/test/delivery-rules-engine.test.ts",
    "packages/daemon/test/event-envelope-committed-before-heard.test.ts",
    "packages/daemon/test/event-notify-envelope.test.ts",
    "packages/daemon/test/fallback-capture-ended-occupants.test.ts",
    "packages/daemon/test/gateway-destination-routing.test.ts",
    "packages/daemon/test/hc-client.test.ts",
    "packages/daemon/test/helpers/lifecycle-ops-daemon.ts",
    "packages/daemon/test/node-codex-app-server.test.ts",
    "packages/daemon/test/owner-notification-routing.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_229_files) {
    assert.ok(NO_UNNECESSARY_TYPE_CONVERSION_FILES.includes(relPath), `workspaces-oi4t.23.229 file missing from NO_UNNECESSARY_TYPE_CONVERSION_FILES: ${relPath}`);
  }
  const slice_workspaces_oi4t_23_230_files = [
    "packages/daemon/test/prompt-blocked-alert.test.ts",
    "packages/daemon/test/ps-summary-stall-red.test.ts",
    "packages/daemon/test/restore-ambiguous-seat-per-seat.test.ts",
    "packages/daemon/test/restore-honesty-d1-continuity-order.test.ts",
    "packages/daemon/test/restore-honesty-d1-d6.test.ts",
    "packages/daemon/test/restore-own-row-cli-bounds.test.ts",
    "packages/daemon/test/slack-durability.test.ts",
    "packages/daemon/test/slack-inbound-files.test.ts",
    "packages/daemon/test/stub-compaction.test.ts",
    "packages/daemon/test/stub-runner-compaction-e2e.test.ts",
    "packages/daemon/test/stub-runner-determinism.test.ts",
    "packages/daemon/test/stub-script.test.ts",
    "packages/daemon/test/transcript-read-redaction.test.ts",
    "packages/daemon/test/up-existing-after-fresh-relaunch-reboot.test.ts",
    "packages/daemon/test/watchdog-evaluation-atomicity-pins.test.ts",
    "packages/daemon/test/watchdog-policy-engine.test.ts",
    "packages/tui/test/terminal-open-auth.test.ts",
    "packages/ui/src/components/dashboard/HostConfigCard.tsx",
    "packages/ui/src/components/topology/TopologyTreeView.tsx",
    "packages/ui/test/fileviewer-resolvable-target.test.tsx",
    "packages/ui/test/setup.ts",
    "packages/ui/test/use-mission-progress-status.test.tsx",
  ];
  for (const relPath of slice_workspaces_oi4t_23_230_files) {
    assert.ok(NO_UNNECESSARY_TYPE_CONVERSION_FILES.includes(relPath), `workspaces-oi4t.23.230 file missing from NO_UNNECESSARY_TYPE_CONVERSION_FILES: ${relPath}`);
  }
  for (const rel of NO_UNNECESSARY_TYPE_CONVERSION_FILES) {
    const cfg = await eslint.calculateConfigForFile(join(ROOT, rel));
    assert.equal(severity(cfg.rules[ruleName]), 2, `${ruleName} must be enabled at error on ${rel}`);
  }
  const probeFile = join(ROOT, NO_UNNECESSARY_TYPE_CONVERSION_FILES[0]);
  const original = readFileSync(probeFile, "utf8");
  const [result] = await eslint.lintText(
    `${original}\nexport function oi4tNtcProbe(s: string): string { return String(s); }\n`,
    { filePath: probeFile },
  );
  assert.ok(
    result.messages.some((m) => m.ruleId === ruleName),
    `${ruleName} control must fire on redundant String() conversion on a string`,
  );
});

test("npm run lint runs ESLint and ShellCheck", () => {
  const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.match(scripts.lint, /&& npm run lint:eslint && npm run lint:shell && npm run lint:python$/);
  assert.equal(scripts["lint:shell"], "node scripts/lint-shell.mjs");
  assert.equal(scripts["lint:eslint"], "node scripts/lint-eslint.mjs");
});

test("oi4t.23.508: no-unnecessary-type-parameters and typed-file lint lists enroll stored-json.ts and every touched file", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const ruleName = "@typescript-eslint/no-unnecessary-type-parameters";
  const javascript = await eslint.calculateConfigForFile(join(ROOT, "scripts/lint-eslint.mjs"));
  assert.ok(javascript.rules[ruleName] === undefined || OFF.has(severity(javascript.rules[ruleName])), `${ruleName} must stay off JavaScript`);
  const slice_workspaces_oi4t_23_508_files = [
    "packages/daemon/src/adapters/sqlite-rig-repository-records.ts",
    "packages/daemon/src/adapters/sqlite-seat-inventory-facts.ts",
    "packages/daemon/src/adapters/sqlite-snapshot-repository.ts",
    "packages/daemon/src/domain/node-inventory.ts",
    "packages/daemon/src/domain/rehydrate-eligibility.ts",
    "packages/daemon/src/domain/rehydrate-snapshot-facts.ts",
    "packages/daemon/src/domain/restore-check-service.ts",
    "packages/daemon/src/domain/restore-orchestrator.ts",
    "packages/daemon/src/domain/restore-plan-preview.ts",
    "packages/daemon/src/domain/restore-source-policy.ts",
    "packages/daemon/src/domain/restore/restore-source-selection.ts",
    "packages/daemon/src/domain/rig-repository.ts",
    "packages/daemon/src/domain/seat-restart-in-place.ts",
    "packages/daemon/src/domain/seat-startup-source.ts",
    "packages/daemon/src/domain/seat/seat-inventory-facts.ts",
    "packages/daemon/src/domain/snapshot-capture.ts",
    "packages/daemon/src/domain/snapshot-repository.ts",
    "packages/daemon/src/domain/stored-json.ts",
    "packages/daemon/test/a3-snapshot-consumers.test.ts",
    "packages/daemon/test/claude-clear-resume.test.ts",
    "packages/daemon/test/helpers/legacy-rehydrate-eligibility.ts",
    "packages/daemon/test/helpers/usable-snapshot.ts",
    "packages/daemon/test/node-row-damage-decisions.test.ts",
    "packages/daemon/test/pod-readers.test.ts",
    "packages/daemon/test/restore-check-own-row-agreement.test.ts",
    "packages/daemon/test/restore-check-plan-saved-row-damage.test.ts",
    "packages/daemon/test/restore-check-plan-seat-cwd.test.ts",
    "packages/daemon/test/restore-check-predicts-refusals.test.ts",
    "packages/daemon/test/restore-check-predicts-skill-conflict.test.ts",
    "packages/daemon/test/restore-honesty-d1-consumers.test.ts",
    "packages/daemon/test/restore-orchestrator.test.ts",
    "packages/daemon/test/restore-plan-parity.test.ts",
    "packages/daemon/test/restore-plan-preview.test.ts",
    "packages/daemon/test/restore-source-policy.test.ts",
    "packages/daemon/test/rig-teardown.test.ts",
    "packages/daemon/test/snapshot-capture.test.ts",
    "packages/daemon/test/snapshot-created-at.test.ts",
    "packages/daemon/test/snapshot-data-boundary.test.ts",
    "packages/daemon/test/snapshot-repository.test.ts",
  ];
  for (const relPath of slice_workspaces_oi4t_23_508_files) {
    assert.ok(NO_CONFUSING_VOID_EXPRESSION_FILES.includes(relPath), `workspaces-oi4t.23.508 file missing from NO_CONFUSING_VOID_EXPRESSION_FILES: ${relPath}`);
    assert.ok(NO_NON_NULL_ASSERTION_FILES.includes(relPath), `workspaces-oi4t.23.508 file missing from NO_NON_NULL_ASSERTION_FILES: ${relPath}`);
    assert.ok(NO_UNNECESSARY_CONDITION_FILES.includes(relPath), `workspaces-oi4t.23.508 file missing from NO_UNNECESSARY_CONDITION_FILES: ${relPath}`);
    assert.ok(NO_EMPTY_FUNCTION_FILES.includes(relPath), `workspaces-oi4t.23.508 file missing from NO_EMPTY_FUNCTION_FILES: ${relPath}`);
    assert.ok(NO_MEANINGLESS_VOID_OPERATOR_FILES.includes(relPath), `workspaces-oi4t.23.508 file missing from NO_MEANINGLESS_VOID_OPERATOR_FILES: ${relPath}`);
    assert.ok(NO_UNNECESSARY_BOOLEAN_LITERAL_COMPARE_FILES.includes(relPath), `workspaces-oi4t.23.508 file missing from NO_UNNECESSARY_BOOLEAN_LITERAL_COMPARE_FILES: ${relPath}`);
    assert.ok(PREFER_NULLISH_COALESCING_FILES.includes(relPath), `workspaces-oi4t.23.508 file missing from PREFER_NULLISH_COALESCING_FILES: ${relPath}`);
    const dotList = relPath.includes("/test/") ? DOT_NOTATION_TEST_FILES : DOT_NOTATION_FILES;
    assert.ok(dotList.includes(relPath), `workspaces-oi4t.23.508 file missing from dot-notation list: ${relPath}`);
    const cfg = await eslint.calculateConfigForFile(join(ROOT, relPath));
    assert.equal(severity(cfg.rules[ruleName]), 2, `${ruleName} must be enabled at error on ${relPath}`);
  }
  const probeFile = join(ROOT, "packages/daemon/src/domain/stored-json.ts");
  const original = readFileSync(probeFile, "utf8");
  const [result] = await eslint.lintText(
    `${original}\nexport function oi4tTparamProbe<T>(raw: string): T { return JSON.parse(raw) as T; }\n`,
    { filePath: probeFile },
  );
  assert.ok(
    result.messages.some((m) => m.ruleId === ruleName),
    `${ruleName} control must fire on single-use unchecked generic`,
  );
});
