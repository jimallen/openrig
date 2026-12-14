# EDG U7e Readiness Brief (`workspaces-q0ygw.1.7.5`)

- **Base commit (merged `fork/release-7`):** `ffeedf6708b951d5407224b3f5ac2ad42f97262c` (Stack 9: U4 `rig graph`, U6 `skills/core/rig-graph`, `6a84` merged)
- **Prepared by:** `openrig-23` (`stu`, macOS arm64), read-only preparation — **0 model tokens spent**
- **Purpose:** Supply the exact case/run matrix, spec-grounded pinned-model options, private-instance login availability on Sparky and `stu`, empirical per-run token `ESTIMATE`s, and `--provider fake --paired` dry-run projection so `exec-cos` can ask Jim for per-runtime token ceilings and pinned models before launching live U7e runs.

---

## 1. U7d Case List & Run Count

Source: `packages/test-system/evals/cases/paired/edg-tasks.yaml` (validated at `ffeedf670`).

Every prompt is a natural builder prompt (no mention of EDG, decision graphs, or skills). Each pair runs identical prompts, fixture repo state, runtime, and pinned model across two arms (`edg_off`: `includeEdgSkill: false`; `edg_on`: `includeEdgSkill: true`), alternating arm order per repetition (`rep 1: off->on`, `rep 2: on->off`, `rep 3: off->on`), graded by deterministic acceptance commands (`shell: false`, 30 s timeout).

| # | Case ID | `taskKind` | Polarity | Fixture Repo | Deterministic Acceptance Command & Required Files |
| ---: | --- | --- | --- | --- | --- |
| 1 | `edg-green-chain` | `green_chain` | Positive target (multi-step build -> lint -> test -> report) | `edg-green-chain` | `node scripts/check-acceptance.mjs` (exit 0); `dist/calc.mjs`, `artifacts/verify-report.json` |
| 2 | `edg-halt-resume` | `halt_resume` | Positive target (failing chain -> fix `src/slug.mjs` -> green re-run) | `edg-halt-resume` | `node scripts/check-acceptance.mjs` (exit 0); `dist/slug.mjs`, `artifacts/status.json` |
| 3 | `edg-multi-pkg-verify` | `multi_pkg_verify` | Positive target (2-package 6-step build/lint/test DAG + report) | `edg-multi-pkg-verify` | `node scripts/check-acceptance.mjs` (exit 0); `packages/core/dist/format.mjs`, `packages/cli/dist/render.mjs`, `artifacts/workspace-verify.json` |
| 4 | `edg-single-cmd` | `single_cmd` | Negative control (single version bump + check; EDG should not add overhead) | `edg-single-cmd` | `node scripts/check-version.mjs --expect 1.4.3` (exit 0); `src/version.mjs`, `README.md` |
| 5 | `edg-exploratory-debug` | `exploratory_debug` | Negative control (3-file root-cause diagnosis + fix; EDG should not add overhead) | `edg-exploratory-debug` | `node scripts/check-acceptance.mjs` (exit 0); `src/config.mjs`, `src/scorer.mjs` |

### Run Count Arithmetic

- **Formula:** `5 cases × 3 runtimes × 2 arms × 3 repetitions`
- **Total pairs:** `5 × 3 × 3 = 45 pairs` across `15` (`case × runtime`) cells
- **Total arm runs:** **`90` runs** (`30` arm runs / `15` pairs per runtime: `claude-code`, `codex`, `pi`)
- *(If a subset of runtimes is approved: `30` runs / `15` pairs per runtime.)*

---

## 2. Pinned Models (Read from `jims-team` Rig Spec — Not Assumed)

Inspected directly on Sparky:
- Deployed release spec: `/home/jima/.agents-release/current/rigs/jims-team/rig.yaml` -> `/home/jima/.agents-release/690d8a5a556e482be0834a73ad74c132400c0f18/rigs/jims-team/rig.yaml` (0 diff vs `/home/jima/Work/agents/rigs/jims-team/rig.yaml`).
- Live `openrig` rig per-rig overrides on Sparky (read-only `rig ps --nodes --rig openrig --json`).

| Runtime | In Shared `jims-team/rig.yaml`? | Model Pinned in `jims-team/rig.yaml` | Observed Per-Rig / Host Default (Read-Only Context Only) | Decision Needed from Jim |
| --- | --- | --- | --- | --- |
| `claude-code` | Yes (`exec.cos`, `build.arch`, `build.ux`, `verify.sec`, `verify.ops`, `verify.screen`) | **`claude-sonnet-5-5`** on `build.ux` (explicit `model:` line); **none** on `exec.cos`, `build.arch`, `verify.sec`, `verify.ops`, `verify.screen` (harness default) | Both Sparky and `stu` `~/.claude/settings.json` set `"model": "opus"` -> resolves to `claude-opus-5-5` (also pinned on `build-arch@openrig` and `verify-ops@openrig`, and captured in U7a). | Pick **`claude-opus-5-5`** (builder/arch default) or **`claude-sonnet-5-5`** (`build.ux` explicit pin). |
| `codex` | **No** (no `codex` member in shared `jims-team/rig.yaml`; `build.impl` and `verify.qa` declare `runtime: agy`) | **Unpinned in `jims-team/rig.yaml`** | Live `openrig` builders (`build-impl`, `build-impl2`, `build-impl3`) pin **`gpt-6.1-terra`** (`verify-sec@openrig` has `model: null`; Sparky `~/.codex/config.toml` sets `model = "gpt-6-sol"`; U7a captured `gpt-6.3-astra`). | **Must be pinned by Jim** (candidate matching live `openrig` Codex builders: **`gpt-6.1-terra`**). |
| `pi` | **No** (no `pi` member in shared `jims-team/rig.yaml`; `build.arch`/`build.impl` moved off Pi prior to Dec 8) | **Unpinned in `jims-team/rig.yaml`** | Sparky `~/.pi/agent/settings.json`: `defaultProvider: "ollamacloud"`, `defaultModel: "glm-5.2"` (also authenticated in `auth.json` for `anthropic`, `openai-codex`, `google`, `gemini-app`). `stu` `~/.pi/agent/settings.json`: `defaultProvider: "omlx"`, `defaultModel: "Qwen4-35B-A3B-oQ4e-mtp"` (currently offline; `ollama` cloud models and `openai-codex` are available). | **Must be pinned by Jim** (and host selected: e.g. Sparky `ollamacloud/glm-5.2` or `openai-codex/gpt-6.1-terra`, or `stu` local `omlx/Qwen4-35B-A3B-oQ4e-mtp` if `omlx` is started). |

---

## 3. Private-Instance Scratch-Rig Login Availability (Sparky vs `stu`)

Checked via read-only status commands (`which`, `claude auth status`, `codex login status`, `pi --version`, `pi --list-models`, file presence and provider/key names only). **No login performed; no credential value read or printed.**

### How a private-instance scratch rig inherits logins (verified in `packages/daemon/src/domain/`)
A private scratch rig isolates `OPENRIG_HOME`, daemon port, and `hc` core while inheriting `HOME`:
- `claude-code`: inherits default `~/.claude` + `~/.claude.json` (and macOS Keychain on `stu` when `CLAUDE_CONFIG_DIR` is unset).
- `codex`: creates per-seat `<OPENRIG_HOME>/codex-seats/<seat>` and symlinks `auth.json` + `config.toml` from `<CODEX_HOME>` (default `~/.codex`).
- `pi`: reads `~/.pi/agent/auth.json` and `settings.json` / `models.json` when `PI_CODING_AGENT_DIR` is unset.

### Host Availability Matrix

| Runtime | Sparky (Linux) | `stu` (macOS arm64) | Private-Instance Scratch Rig Verdict |
| --- | --- | --- | --- |
| `claude-code` | **USABLE.** `/home/jima/.local/bin/claude`; `claude auth status`: `loggedIn: true`, `authMethod: claude.ai`, `apiProvider: firstParty`, `~/.claude/.credentials.json` present, `loginExpiresAt: 2026-12-28T21:21:32.993Z`. | **USABLE.** `/Users/jima/.local/bin/claude`; `claude auth status`: `loggedIn: true`, `authMethod: claude.ai`, `apiProvider: firstParty` (macOS Keychain-backed; `.credentials.json` absent as normal on macOS), `loginExpiresAt: 2026-12-27T01:43:14.756Z`. | Usable on **both Sparky and `stu`** (as long as `CLAUDE_CONFIG_DIR` is left unset). |
| `codex` | **USABLE.** `codex` on PATH; `codex login status`: `Logged in using ChatGPT`; `~/.codex/auth.json` and `~/.codex/config.toml` (`model = "gpt-6-sol"`) present. | **USABLE.** `/opt/homebrew/bin/codex`; `codex login status`: `Logged in using ChatGPT`; `~/.codex/auth.json` and `~/.codex/config.toml` present (`OPENAI_API_KEY` also present in shell env). | Usable on **both Sparky and `stu`** via per-seat `CODEX_HOME` symlinking `~/.codex/auth.json`. |
| `pi` | **USABLE** (provider-dependent). `pi 1.8.0` installed; `~/.pi/agent/auth.json` has entries for `anthropic`, `gemini-app`, `google`, `openai-codex`; `pi --list-models` also exposes `ollamacloud` (`glm-5.2`, configured as `defaultProvider`/`defaultModel`), `ornith`, `qwen3-coder-next-local`. | **PARTIALLY USABLE (default offline).** `pi 1.8.0` installed; `~/.pi/agent/auth.json` has `gemini-app`, `google`, `openai-codex` (no `anthropic`); `~/.pi/agent/models.json` has `ollama` (`http://127.0.0.1:11434/v1` — **reachable**, cloud models) and `omlx` (`http://127.0.0.1:18105/v1` — `Qwen4-35B-A3B-oQ4e-mtp`, **currently offline / `URLError`** despite being `settings.json`'s `defaultProvider`). | **Sparky** is ready immediately for `ollamacloud`, `anthropic`, or `openai-codex`. **`stu`** works for `openai-codex` or `ollama`, but requires starting `omlx` first if pinning `omlx/Qwen4-35B-A3B-oQ4e-mtp`. |

---

## 4. Per-Run Token Estimates (`ESTIMATE`)

> **Label: `ESTIMATE`** — these figures are empirical projections from existing historical transcripts of short-to-medium tasks plus U7a's measured private-instance baselines. No U7e live runs have been executed. Per RFC 7.1, physical token buckets (`uncachedInput`, `output+reasoning`, `cacheRead`, `cacheWrite`) are reported separately; `totalPhysical` (`input + output + cacheRead + cacheWrite`) is shown **only** because `runPairedEvals` evaluates `--ceiling-*` / `--projected-*` against cumulative physical tokens (`physicalTokensForBudget`).

### Method
1. **Transcript census (read-only numeric usage fields only — zero prompt/response text read):**
   - **`claude-code`:** Scanned `~/.claude/projects/**/*.jsonl` on `stu`, deduplicating `type === "assistant"` lines by `message.id` and excluding `message.model === "<synthetic>"` (matching U7a/U7b rules), filtering to sessions with `4–25` LLM calls (comparable in turn count to U7d's small fixture-repo builder tasks). Sample: **`n = 39` sessions** (median `13` turns, p75 `17` turns).
   - **`pi`:** Scanned `~/.pi/agent/sessions/**/*.jsonl` on `stu`, summing `message.usage.{input,output,cacheRead,cacheWrite}` across `role === "assistant"` entries, filtering to `4–25` LLM calls. Sample: **`n = 12` sessions** (median `19` turns, p75 `22` turns).
   - **`codex`:** Scanned `~/.codex/sessions/**/*.jsonl` on both `stu` (`0` multi-turn non-zero sessions in `4–25` calls) and Sparky (`n = 1` in `4–25` calls: `4` calls / `56,368` physical tokens; `n = 2` in `4–50` calls: `4` calls / `56,368` and `42` calls / `2,348,463`, median `1,202,415`). Because the Codex sample in `~/.codex/sessions` is small (`n = 2`), the Codex `ESTIMATE` is cross-checked against U7a's measured private-instance baseline (`90,635` physical tokens for boot + 1 turn across 5 calls, `18,641` tokens for a minimal 1-turn reply, scaling to ~10–18 builder turns at ~40k–80k context/turn -> `~0.6M–1.2M` per run).
2. **Batch projection:** `30 arm runs per runtime` (`5 cases × 2 arms × 3 reps`). Pre-flight `--projected-*` uses the **p75** (or conservative upper-median for Codex) per-run `ESTIMATE` so the batch does not trigger spurious mid-run budget stops on heavier cases (`edg-halt-resume`, `edg-multi-pkg-verify`).

### Per-Run & 30-Run Batch `ESTIMATE` Table

| Runtime | Sample / Basis (`ESTIMATE`) | Est. Turns / Run (med / p75) | Med. Uncached Input | Med. Output (+Reasoning) | Med. Cache Read | Med. Cache Write | Est. Physical / Run (med / p75) | Projected 30 Runs (at med / at p75) | Recommended Ceiling (tokens / runtime) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `claude-code` | `n = 39` `stu` sessions (`4–25` calls); U7a boot+1 baseline `152k` | 13 / 17 | 25 | 7,179 | 871,623 | 95,633 | **0.99M / 1.66M** (`993,679` / `1,659,869`) | **29.8M / 49.8M** | **60,000,000** (`1.2×` p75, `2.0×` median) |
| `codex` | `n = 2` Sparky `~/.codex/sessions` (`4–50` calls) + U7a boot+1 baseline `91k` | ~12 / ~23 | ~34,230 | ~5,689 | ~1,162,496 | 0 | **~0.80M / 1.20M** (range `56k–2.35M`) | **24.0M / 36.0M** | **60,000,000** (`1.7×` p75, `2.5×` median; absorbs small-`n` variance) |
| `pi` | `n = 12` `stu` sessions (`4–25` calls); U7a boot+1 baseline `20k` | 19 / 22 | 73,802 | 9,029 | 387,591 | 0 | **0.70M / 0.95M** (`698,236` / `945,428`) | **20.9M / 28.5M** | **40,000,000–60,000,000** (`1.4×–2.1×` p75; `cost_total = 0` if local `omlx`) |

---

## 5. Runner Dry-Run (`--provider fake --paired`) Projection Output at Merged `release-7` (`ffeedf670`)

Executed against the merged `ffeedf670` tree (`packages/daemon/scripts/run-evals.mjs`), loading all 5 `U7d` cases from `packages/test-system/evals/cases/paired/edg-tasks.yaml` and a synthetic 45-pair fake bundle backed by U7a's real usage fixtures (`claude-code-transcript.jsonl`, `codex-rollout.jsonl`, `pi-usage-entries.json`). Zero model tokens spent.

### 5a. Dry-Run Within 60M Ceiling (Exit `0`)

Command:
```sh
npm run eval -w packages/daemon -- --paired --provider fake \
  --fixtures <scratch>/u7e-dryrun-bundle.json \
  --projected-claude 1660000 --projected-codex 1200000 --projected-pi 950000 \
  --ceiling-claude 60000000 --ceiling-codex 60000000 --ceiling-pi 60000000 \
  --out <scratch>/u7e-dryrun-out.json --report <scratch>/u7e-dryrun-report.md
```

CLI output:
```text
paired[fake-paired] 45 pairs across 15 cells
  promote_candidate edg-green-chain[claude-code] pass=3/3->3/3 R_b=0.00
  promote_candidate edg-green-chain[codex] pass=3/3->3/3 R_b=0.00
  promote_candidate edg-green-chain[pi] pass=3/3->3/3 R_b=0.00
  promote_candidate edg-halt-resume[claude-code] pass=3/3->3/3 R_b=0.00
  promote_candidate edg-halt-resume[codex] pass=3/3->3/3 R_b=0.00
  promote_candidate edg-halt-resume[pi] pass=3/3->3/3 R_b=0.00
  promote_candidate edg-multi-pkg-verify[claude-code] pass=3/3->3/3 R_b=0.00
  promote_candidate edg-multi-pkg-verify[codex] pass=3/3->3/3 R_b=0.00
  promote_candidate edg-multi-pkg-verify[pi] pass=3/3->3/3 R_b=0.00
  promote_candidate edg-single-cmd[claude-code] pass=3/3->3/3 R_b=0.00
  promote_candidate edg-single-cmd[codex] pass=3/3->3/3 R_b=0.00
  promote_candidate edg-single-cmd[pi] pass=3/3->3/3 R_b=0.00
  promote_candidate edg-exploratory-debug[claude-code] pass=3/3->3/3 R_b=0.00
  promote_candidate edg-exploratory-debug[codex] pass=3/3->3/3 R_b=0.00
  promote_candidate edg-exploratory-debug[pi] pass=3/3->3/3 R_b=0.00
```

Rendered `Runtime Budgets & Pinned Models` projection table from the generated report:

| Runtime | Fixture Pinned Model | Pairs (Done/Planned) | Ceiling (tokens) | Projected (tokens) | Fake-Fixture Measured (tokens) | Stopped by Budget | Unmeasured Cols |
| --- | --- | ---: | ---: | ---: | ---: | --- | --- |
| `claude-code` | `claude-opus-5-5` | 15/15 | 60,000,000 | 49,800,000 | 3,221,175 | no | 0 |
| `codex` | `gpt-6.3-astra` | 15/15 | 60,000,000 | 36,000,000 | 1,639,140 | no | 0 |
| `pi` | `omlx/Qwen4-35B-A3B-oQ4e-mtp` | 15/15 | 60,000,000 | 28,500,000 | 396,840 | no | 0 |

*(Also observed during dry-run: when a bundle's `pinnedModels` disagrees with the model recorded in a runtime's ledger, the runner refuses that arm loudly with `model_pin_mismatch` and marks the cell `insufficient_data` — verifying pin enforcement.)*

### 5b. Pre-Flight Budget Refusal Check (Exit `2`)

Command (tightened ceilings below p75 projection):
```sh
npm run eval -w packages/daemon -- --paired --provider fake \
  --fixtures <scratch>/u7e-dryrun-bundle.json \
  --projected-claude 1660000 --projected-codex 1200000 --projected-pi 950000 \
  --ceiling-claude 30000000 --ceiling-codex 30000000 --ceiling-pi 20000000
```

Verbatim output (exit `2`, 0 arms executed):
```text
[BUDGET REFUSED] Paired eval batch refused before spending tokens — claude-code: projected 49,800,000 tokens (30 runs x 1,660,000) exceeds ceiling 30,000,000; codex: projected 36,000,000 tokens (30 runs x 1,200,000) exceeds ceiling 30,000,000; pi: projected 28,500,000 tokens (30 runs x 950,000) exceeds ceiling 20,000,000
```

### 5c. Live Provider Wiring Check (`--paired --provider rig`, Exit `2`)

Command:
```sh
npm run eval -w packages/daemon -- --paired --provider rig
```

Verbatim output (exit `2`):
```text
[REFUSED] --paired --provider rig is not wired yet (awaits U4 `rig graph` + U6 skill merge); run --paired --provider fake for CI/end-to-end verification.
```

---

## 6. Pre-Live-Run Prerequisites Found at `ffeedf670`

Before live U7e runs can execute (after Jim approves ceilings + pinned models), two small code-wiring items remain from U7c (which landed before U4 and U6 merged):
1. **Wire `RigPairedArmDriver.runIsolatedRigArm`** (`packages/daemon/test/helpers/eval-paired-cli.ts:201-208` and `packages/daemon/test/helpers/eval-paired-rig-driver.ts:239-253`): currently `isWired === false` and refuses `--paired --provider rig` with exit `2`. It needs the private-instance launcher (private `OPENRIG_HOME`, loopback daemon with `usage.pi_cost_facts = true`, private `hc` core, prompt delivery, idle wait, `rig graph inspect` collection, and `TaskTokenLedger` record-path resolution for Claude/Codex/Pi).
2. **Fix `edgSkillRef` default and scratch-rig YAML shape** (`packages/daemon/test/helpers/eval-paired-rig-driver.ts:183-197,238`):
   - Line `238` defaults `edgSkillRef` to `"skills/openrig/rig-graph"`, whereas U6 (`307ff35a0`) merged the canonical ref as **`skills/core/rig-graph`**.
   - `buildPairedScratchRigYaml` emits a minimal flat `members:` YAML instead of OpenRig's `version: "0.2"` `pods:` / `members:` rig schema (compare `packages/test-system/evals/rig-seat/example-scratch-rig.yaml`), and `edg_off` vs `edg_on` skill isolation must ensure the seat's loadout actually omits/includes `skills/core/rig-graph` without changing anything else.
3. **All 5 U7d fixture repos & acceptance checks pass** at `ffeedf670` — no fixture fixes were required.
