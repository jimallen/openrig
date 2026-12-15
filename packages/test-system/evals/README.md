# test-system/evals — the live-model eval harness (a DIFFERENT gate from scenarios)

Two gates, one per question-kind — the legible split the desk ruled
(qitem-20260824042353-045e8f4a):

- `../scenarios/` = the DETERMINISM gate. Stub seats, scripted replies, judgment-free.
  Asks: does the STRUCTURE hold? (`run-scenarios.mjs`, `packages/daemon/test/helpers/scenario-*.ts`)
- `./` (evals) = the LIVE-MODEL gate. A REAL seat receives a NATURAL prompt and DECIDES.
  Asks: does a seat pull the right context entry BEFORE acting, and follow it AFTER loading?
  (`run-evals.mjs`, `packages/daemon/test/helpers/eval-*.ts`)

ONE eval harness serves BOTH slices through one portable `EvalCase` shape (anti-fork — the ruling
also amends slice-05 Q3 so there is one eval convention, not two):
- slice-07: SELECTION-before-LOADING — does the seat pull `rig context get <ref>` for a natural prompt?
- slice-05: BEHAVIOR-after-DELIVERY — does it follow what it loaded?

Grading:
- DOOR grade = deterministic expected-command-pattern match (+ loading order: get precedes action).
  This is what the CE-08 thinning gate consumes.
- Rubric (1-5) rides each case as authored text; the LLM-judge is OPTIONAL and DEFERRED (API-gated,
  agent-browser's `--judge` shape) — switch it on later without re-authoring the cases.

Layout:
- `cases/selection.yaml`, `cases/loading.yaml` — selection + loading `EvalCase`s as YAML lists
  (natural prompt, expected patterns, order, rubric), validated by `eval-schema.ts` at load.
- `fixtures/` — canonical-ref packs backing the structural canonical-ref checks only. The LIVE run
  does NOT point a seat at these; per Repair 2 the eval resolves refs against the EXACT production
  package (built by `generate-context-packs.mjs`), so fixture-vs-production drift fails structurally.
- runner + grader code lives in `packages/daemon/test/helpers/eval-*.ts` (vitest-wired); the standalone
  entry is `packages/daemon/scripts/run-evals.mjs` (`--provider fake`, the default, grades transcripts
  from `--transcripts`; `--provider rig` drives a live seat), run via
  `npm run eval -w packages/daemon -- [args]`
  (the TS helpers need the tsx loader, which that command supplies) — mirroring the scenario system's
  split, node/tsx/vitest.

Status: built. `npm test` covers the harness without a model (`packages/daemon/test/eval-*.test.ts`);
live `--provider rig` runs are manual, and CI does not run them.

Live paired runs with claude-code arms (`--paired --provider rig`) need an eval Claude home, named by
`OPENRIG_EVAL_CLAUDE_HOME`. Every claude-code arm runs with it as its `claude_config_dir`, so the arm's
Claude state never reaches the operator's `~/.claude.json` or `~/.claude/`. The operator creates the
folder once and logs in to it (`CLAUDE_CONFIG_DIR=<dir> claude`, then `/login`); no agent or script
creates, copies or links a credential. The run is refused before any arm starts when the setting is
unset, names the default home or HOME (or a link to either), names a missing folder, or names a home
that `claude auth status` reports as not logged in. It is also refused, before the login is read, when the
home lacks the first-run state an arm cannot answer unattended, each gap named by its file and key:
`settings.json` `theme` (Claude opens a fresh home on its theme picker), `settings.json`
`skipDangerousModePermissionPrompt: true` (the bypass-permissions warning), and `.claude.json`
`hasCompletedOnboarding: true` (the onboarding flow). Logging in some other way (`claude auth login`) skips
the first run, so run Claude once interactively in the home (`CLAUDE_CONFIG_DIR=<dir> claude`: choose a
theme, then `/login`) and set `skipDangerousModePermissionPrompt: true` in its `settings.json`. Workspace
trust is not part of this check: each arm's workspace is new, and the bootstrap writes its entry. When an
arm still stops at a dialog, `rig up`'s failure quotes the seat's pane, so the report names it. Each
claude-code arm then fails unless its
workspace's trust entry is in the eval home and in neither the operator's nor the private daemon's
`.claude.json`.
