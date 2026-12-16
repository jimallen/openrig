// The repo's linter (workspaces-wwb). `npm run lint` runs it after the type checks; `npm run lint:eslint` runs it alone.
//
// Rule set: ESLint's recommended rules and typescript-eslint's recommended rules on every JavaScript and TypeScript
// file, plus typescript-eslint's type-aware recommended rules on every file a package tsconfig covers. Nothing here
// turns a rule off. The only rules off are the ones typescript-eslint's own preset switches off for TypeScript files
// because the type checker or its replacement rule covers them (its `eslint-recommended` block, e.g. no-undef).
//
// Existing findings are debt, not silenced: eslint-suppressions.json records them per file and per rule, ESLint
// applies it automatically, a count above it fails, and a count below it also fails until it is lowered with
// `npm run lint:eslint -- --prune`, so the record only ever shrinks. Inline directive comments (the ones that
// disable a rule or configure one in a file) have no effect: `noInlineConfig` is on.
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";

/** Files a tsconfig covers, linted with type information (each through its nearest tsconfig.json). TypeScript module files (.mts,
 *  .cts) included (workspaces-5773m): scripts/ and packages/cli/scripts/ hold declaration files for their .mjs scripts, each folder with
 *  its own narrow tsconfig.json. scripts/eslint-typed-files.test.mjs fails when a tracked .mts/.cts file falls outside this set. */
export const TYPED_FILES = [
  "packages/{daemon,cli,ui,tui}/src/**/*.{ts,tsx,mts,cts}",
  "packages/{daemon,cli,ui,tui}/test/**/*.{ts,tsx,mts,cts}",
  "packages/ui/twin/**/*.{ts,tsx,mts,cts}",
  "packages/cli/scripts/**/*.{mts,cts}",
  "scripts/**/*.{mts,cts}",
];

/** Monotone positive scope for @typescript-eslint/no-confusing-void-expression (workspaces-oi4t.23.60+). */
export const NO_CONFUSING_VOID_EXPRESSION_FILES = [
  "packages/daemon/src/adapters/agy-runtime-adapter.ts",
  "packages/daemon/src/adapters/bounded-probe-exec.ts",
  "packages/daemon/src/adapters/claude-agents-listing.ts",
  "packages/daemon/src/adapters/claude-code-adapter.ts",
  "packages/daemon/src/adapters/claude-lsp-wrapper.ts",
  "packages/daemon/src/adapters/code-mode-mcp-server.ts",
  "packages/daemon/src/adapters/codex-paste-hop.ts",
  "packages/daemon/src/adapters/codex-runtime-adapter.ts",
  "packages/daemon/src/adapters/command-seat-tasks.ts",
  "packages/daemon/src/adapters/darwin-lsof-cwds.ts",
  "packages/daemon/src/adapters/hc-attach.ts",
  "packages/daemon/src/adapters/hc-capture.ts",
  "packages/daemon/src/adapters/hc-client.ts",
  "packages/daemon/src/adapters/hc-core-watch.ts",
  "packages/daemon/src/adapters/hc-input.ts",
  "packages/daemon/src/adapters/hc-lifecycle.ts",
  "packages/daemon/src/adapters/hc-placement-names.ts",
  "packages/daemon/src/adapters/hc-runtime-requirements.ts",
  "packages/daemon/src/adapters/hc-seat-terminal-status.ts",
  "packages/daemon/src/adapters/hc-seat.ts",
  "packages/daemon/src/adapters/hc-viewer.ts",
  "packages/daemon/src/adapters/healthz-response-body.ts",
  "packages/daemon/src/adapters/herdr-app-cli.ts",
  "packages/daemon/src/adapters/native-inbox-os.ts",
  "packages/daemon/src/adapters/node-bundle-fs-ops.ts",
  "packages/daemon/src/adapters/node-bundle-router-files.ts",
  "packages/daemon/src/adapters/node-cli-probe.ts",
  "packages/daemon/src/adapters/node-codex-app-server.ts",
  "packages/daemon/src/adapters/node-credential-file-ops.ts",
  "packages/daemon/src/adapters/node-request-arrival.ts",
  "packages/daemon/src/adapters/node-slack-socket-time.ts",
  "packages/daemon/src/adapters/node-slack-socket.ts",
  "packages/daemon/src/adapters/node-slack-state-files.ts",
  "packages/daemon/src/adapters/node-transcript-files.ts",
  "packages/daemon/src/adapters/pending-renewal-runner.ts",
  "packages/daemon/src/adapters/pi-model-overrides.ts",
  "packages/daemon/src/adapters/pi-operator-login.ts",
  "packages/daemon/src/adapters/pi-runner.ts",
  "packages/daemon/src/adapters/pi-settings.ts",
  "packages/daemon/src/adapters/pi-tui-runner.ts",
  "packages/daemon/src/adapters/plugin-vendor-fs.ts",
  "packages/daemon/src/adapters/remote-daemon-http.ts",
  "packages/daemon/src/adapters/runner-pane-io.ts",
  "packages/daemon/src/adapters/seat-runtime-probe.ts",
  "packages/daemon/src/adapters/slow-op-worker-sink.ts",
  "packages/daemon/src/adapters/sqlite-restore-composition.ts",
  "packages/daemon/src/adapters/sqlite-rig-teardown.ts",
  "packages/daemon/src/adapters/stub-runner.ts",
  "packages/daemon/src/adapters/unrepresented-seat-prompt-notice.ts",
  "packages/daemon/src/adapters/verified-credential-fetch.ts",
  "packages/daemon/src/domain/bundle/bundle-source-resolver.ts",
  "packages/daemon/src/domain/bundle/bundle-types.ts",
  "packages/daemon/src/domain/gateway/slack/slack-subsystem.ts",
  "packages/daemon/src/domain/gateway/slack/socket-inbound.ts",
  "packages/daemon/src/domain/health/health-passive-ceremony.ts",
  "packages/daemon/src/domain/kernel-boot-tracker.ts",
  "packages/daemon/src/domain/model-divergence/model-divergence-monitor.ts",
  "packages/daemon/src/domain/provider/codex/codex-seat-home.ts",
  "packages/daemon/src/domain/queue-repository.ts",
  "packages/daemon/src/domain/queue-wake-ladder.ts",
  "packages/daemon/src/domain/request-phase-observer.ts",
  "packages/daemon/src/domain/restore-orchestrator.ts",
  "packages/daemon/src/domain/rig-repository.ts",
  "packages/daemon/src/domain/seat-identity-reconciler.ts",
  "packages/daemon/src/domain/session-transport.ts",
  "packages/daemon/src/domain/slow-op-recorder.ts",
  "packages/daemon/src/domain/transcript-rotation.ts",
  "packages/daemon/src/domain/watchdog-scheduler.ts",
  "packages/daemon/src/index.ts",
  "packages/daemon/src/middleware/browser-boundary.ts",
  "packages/daemon/src/routes/mission-control.ts",
  "packages/daemon/src/routes/projects.ts",
  "packages/daemon/src/routes/views.ts",
  "packages/daemon/src/routes/watchdog.ts",
  "packages/daemon/src/routes/workflow.ts",
  "packages/daemon/src/startup.ts",
];

/** Monotone positive scope for @typescript-eslint/no-non-null-assertion (workspaces-oi4t.23.4+):
 *  each cohort appends its files here until every typed file is covered and the rule moves into openrig/pattern-rules. */
export const NO_NON_NULL_ASSERTION_FILES = [
  "packages/daemon/src/adapters/claude-resume.ts",
  "packages/daemon/src/adapters/seat-hops.ts",
  "packages/daemon/src/adapters/tmux.ts",
  "packages/daemon/src/domain/gateway/slack/channel-recovery.ts",
  "packages/daemon/src/domain/health/health-detectors.ts",
  "packages/daemon/src/domain/host-memory-watch.ts",
  "packages/daemon/src/domain/native-process-lineage.ts",
  "packages/daemon/src/domain/profile-resolver.ts",
  "packages/daemon/src/domain/queue-repository.ts",
  "packages/daemon/src/domain/queue-wake-ladder.ts",
  "packages/daemon/src/domain/restore-orchestrator.ts",
  "packages/daemon/src/domain/rigspec-instantiator.ts",
  "packages/daemon/src/domain/session-transport.ts",
  "packages/daemon/src/domain/usage-series.ts",
];

export default defineConfig(
  {
    name: "openrig/ignores",
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/twin-out/**",
      "**/coverage/**",
      // Build output git ignores: the copies the cli build assembles (packages/cli/.gitignore). The runner lints only
      // what git sees; these keep a direct `eslint .` from linting them too.
      "packages/cli/daemon/**",
      "packages/cli/ui/**",
      "packages/cli/tui/**",
      "packages/daemon/context-packs/**",
      ".rig-worktrees/**",
      ".workspaces/**",
      ".worktrees/**",
      ".evidence/**",
      "demo/proof/**",
      // Third-party code, vendored verbatim.
      "packages/daemon/assets/plugins/openrig-core/hooks/scripts/vendor/**",
    ],
  },
  {
    name: "openrig/linter-options",
    linterOptions: {
      noInlineConfig: true,
      reportUnusedDisableDirectives: "error",
      reportUnusedInlineConfigs: "error",
    },
  },
  {
    name: "openrig/globals",
    languageOptions: { globals: { ...globals.node } },
  },
  {
    name: "openrig/browser-globals",
    files: ["packages/ui/src/**", "packages/ui/twin/**"],
    languageOptions: { globals: { ...globals.browser } },
  },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    name: "openrig/core-tail-rules",
    files: ["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
    rules: { "no-var": "error", "prefer-const": "error" },
  },
  {
    name: "openrig/pattern-rules",
    files: ["**/*.{ts,tsx,mts,cts}"],
    rules: {
      "@typescript-eslint/adjacent-overload-signatures": "error",
      "@typescript-eslint/array-type": "error",
      "@typescript-eslint/ban-tslint-comment": "error",
      "@typescript-eslint/consistent-generic-constructors": ["error", "type-annotation"],
      "@typescript-eslint/consistent-indexed-object-style": "error",
      "@typescript-eslint/consistent-type-assertions": "error",
      "@typescript-eslint/consistent-type-definitions": ["error", "interface"],
      "@typescript-eslint/prefer-function-type": "error",
      "@typescript-eslint/prefer-for-of": "error",
      "@typescript-eslint/no-dynamic-delete": "error",
      "@typescript-eslint/no-invalid-void-type": "error",
      "@typescript-eslint/no-extraneous-class": "error",
      "@typescript-eslint/class-literal-property-style": "error",
      "@typescript-eslint/no-confusing-non-null-assertion": "error",
      "@typescript-eslint/no-non-null-asserted-nullish-coalescing": "error",
      "@typescript-eslint/no-useless-constructor": "error",
      "@typescript-eslint/prefer-literal-enum-member": "error",
    },
  },
  {
    name: "openrig/no-non-null-assertion-cohort",
    files: NO_NON_NULL_ASSERTION_FILES,
    rules: {
      "@typescript-eslint/no-non-null-assertion": "error",
    },
  },
  {
    name: "openrig/type-aware",
    files: TYPED_FILES,
    extends: [tseslint.configs.recommendedTypeCheckedOnly],
    rules: {
      "@typescript-eslint/non-nullable-type-assertion-style": "error",
      "@typescript-eslint/use-unknown-in-catch-callback-variable": "error",
      "@typescript-eslint/no-useless-default-assignment": "error",
      "@typescript-eslint/return-await": ["error", "in-try-catch"],
      "@typescript-eslint/prefer-reduce-type-parameter": "error",
      "@typescript-eslint/prefer-regexp-exec": "error",
      "@typescript-eslint/prefer-includes": "error",
      "@typescript-eslint/prefer-string-starts-ends-with": "error",
      "@typescript-eslint/prefer-find": "error",
      "@typescript-eslint/no-deprecated": "error",
      "@typescript-eslint/no-misused-spread": "error",
      "@typescript-eslint/no-generated-empty-object-type": "error",
      "@typescript-eslint/no-mixed-enums": "error",
      "@typescript-eslint/no-unsafe-enum-assignment": "error",
      "@typescript-eslint/prefer-return-this-type": "error",
      "@typescript-eslint/related-getter-setter-pairs": "error",
      "@typescript-eslint/restrict-template-expressions": ["error", {
        allow: [],
        allowAny: false,
        allowArray: false,
        allowBoolean: false,
        allowNever: false,
        allowNullish: false,
        allowNumber: false,
        allowRegExp: false,
      }],
      "@typescript-eslint/restrict-plus-operands": ["error", {
        allowAny: false,
        allowBoolean: false,
        allowNullish: false,
        allowNumberAndString: false,
        allowRegExp: false,
        skipCompoundAssignments: false,
      }],
    },
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
  },
  {
    name: "openrig/no-confusing-void-expression",
    files: NO_CONFUSING_VOID_EXPRESSION_FILES,
    rules: {
      "@typescript-eslint/no-confusing-void-expression": "error",
    },
  },
);
