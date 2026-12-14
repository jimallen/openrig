# U7a — Measured Runtime Usage Records & Field Table (`workspaces-q0ygw.1.7.1`)

Redacted usage-bearing fixtures captured from a **private OpenRig instance** (private `OPENRIG_HOME`, private loopback port via `OPENRIG_TEST_LISTENER=loopback`, private `hc` core, isolated workspace `/workspace/u7a-probe`; zero contact with live daemons or live seats) at `release-7` commit `47472106935f0a1fe8743c2b6b01db701ebf20e0`.

**No parser is implemented in U7a.** These fixtures and tables are the measured contract for **U7b** (`TaskTokenLedger` port + three runtime adapters).

## Capture Provenance

| Runtime | Status | CLI Version | Observed Model / Provider | Prompt | Fixtures |
| --- | --- | --- | --- | --- | --- |
| `claude-code` | Captured | `2.1.345` (transcript reports `2.1.346`) | `claude-opus-5-5` (first-party `claude.ai`) | `Reply with exactly one word: OK` | `claude-code-transcript.jsonl` |
| `codex` | Captured | `0.177.3` | `gpt-6.3-astra` (`openai`) | `Reply with exactly one word: OK` | `codex-rollout.jsonl` |
| `pi` | Captured | `1.8.0` (`usage.pi_cost_facts=true`) | `Qwen4-35B-A3B-oQ4e-mtp` (`omlx`, `openai-completions`) | `Reply with exactly one word: OK` | `pi-session.jsonl`, `pi-usage-entries.json` |

Redaction applied to all fixtures: all real filesystem paths replaced with `/workspace/u7a-probe`, all UUIDs/ULIDs/message/request/response/tool-call IDs replaced with deterministic synthetic IDs (preserving equality and parent links), all account/user IDs and rate-limit state removed, and all prompt/thinking/tool text replaced with `[REDACTED]` except the literal probe prompt `"Reply with exactly one word: OK"` and `"OK"` reply. All timestamps and numeric token/cost fields are preserved verbatim from the private-instance capture.

---

## 1. `claude-code` (`claude-code-transcript.jsonl`)

**Source file:** `<CLAUDE_CONFIG_DIR>/projects/<encoded-cwd>/<session-uuid>.jsonl` (append-only session transcript JSONL).

**Critical structural finding (deduplication required):** Claude Code writes **one `type: "assistant"` JSONL line per content block** (`thinking`, `tool_use`, `text`, indexed by `apiBlockIndex`), and **every line belonging to the same LLM API call repeats the exact same `message.id`, `requestId`, and `message.usage`**. For example:
- Call #1 (startup tool use): lines 2 and 3 both carry `message.id = "msg_redacted_01"` (`apiBlockIndex` 0 and 1) and identical `message.usage`.
- Call #2 (startup reply): lines 5 and 6 both carry `message.id = "msg_redacted_02"` and identical `message.usage`.
- Call #3 (trivial prompt `"OK"`): lines 8 and 9 both carry `message.id = "msg_redacted_03"` and identical `message.usage`.

Summing every `type === "assistant"` line without deduplicating by `message.id` (taking the last line per `message.id` within the window) **double- or triple-counts every call**. Also observed on a separate unauthenticated private-instance run: local error/auth-refusal turns emit `type: "assistant"` with `message.model === "<synthetic>"`, `requestId === undefined`, and all-zero usage; U7b should exclude synthetic non-API messages.

| Field Path | Type | Scope | Meaning | Shown in Captured Record |
| --- | --- | --- | --- | --- |
| `type` | `"assistant"` | Per content block | Usage-bearing transcript record type (`"user"` marks turn boundaries; note OpenRig-delivered peer messages carry `isMeta: true`, line 7). | `claude-code-transcript.jsonl:8,9` |
| `timestamp` | ISO-8601 string | Per content block | UTC timestamp when the record was appended; used for `[start, end]` window filtering. | `claude-code-transcript.jsonl:8` (`"2026-12-14T12:48:34.060Z"`) |
| `isSidechain` | boolean | Per record | `false` for main seat conversation; `true` for subagent sidechains. | `claude-code-transcript.jsonl:8` (`false`) |
| `requestId` | string \| absent | Per API call | Anthropic API request ID; shared across all content-block lines of one call (absent on `<synthetic>` local errors). | `claude-code-transcript.jsonl:8,9` (`"req_redacted_03"`) |
| `apiBlockIndex` | integer | Per content block | 0-based index of the content block emitted for this `message.id` (`0` = `thinking`, `1` = `text`/`tool_use`). | `claude-code-transcript.jsonl:8` (`0`), `:9` (`1`) |
| `message.id` | string | Per API call | **Deduplication key.** Shared by every content-block line produced by a single API call. | `claude-code-transcript.jsonl:8,9` (`"msg_redacted_03"`) |
| `message.model` | string | Per API call | Model ID returned by the API (or `"<synthetic>"` on local error turns). | `claude-code-transcript.jsonl:8` (`"claude-opus-5-5"`) |
| `message.stop_reason` | string \| null | Per API call | API stop reason (`"tool_use"`, `"end_turn"`, `"stop_sequence"`). | `claude-code-transcript.jsonl:2` (`"tool_use"`), `:8` (`"end_turn"`) |
| `message.usage.input_tokens` | integer | **Per-call** | Uncached prompt input tokens (**excludes** `cache_read_input_tokens` and `cache_creation_input_tokens`). | `claude-code-transcript.jsonl:8` (`4`) |
| `message.usage.output_tokens` | integer | **Per-call** | Output tokens generated by the call (**includes** `output_tokens_details.thinking_tokens`). | `claude-code-transcript.jsonl:8` (`37`) |
| `message.usage.output_tokens_details.thinking_tokens` | integer \| null | **Per-call** | Subset of `output_tokens` spent on thinking blocks (informational breakdown; do not add to `output_tokens`). | `claude-code-transcript.jsonl:8` (`33`) |
| `message.usage.cache_read_input_tokens` | integer | **Per-call** | Prompt tokens served from prompt cache (disjoint from `input_tokens` and `cache_creation_input_tokens`). | `claude-code-transcript.jsonl:8` (`61871`) |
| `message.usage.cache_creation_input_tokens` | integer | **Per-call** | Prompt tokens written into prompt cache (disjoint from `input_tokens` and `cache_read_input_tokens`). | `claude-code-transcript.jsonl:8` (`560`) |
| `message.usage.cache_creation.ephemeral_5m_input_tokens` | integer | **Per-call** | 5-minute TTL subset of `cache_creation_input_tokens`. | `claude-code-transcript.jsonl:8` (`0`) |
| `message.usage.cache_creation.ephemeral_1h_input_tokens` | integer | **Per-call** | 1-hour TTL subset of `cache_creation_input_tokens`. | `claude-code-transcript.jsonl:8` (`560`) |
| `message.usage.iterations` | array | **Per-call** | Per-iteration breakdown within the API call; in single-iteration messages its fields mirror the parent `usage` object. | `claude-code-transcript.jsonl:8` |

*Cross-check against OpenRig's `usage_samples` (`claude_statusline_json`) from the same run:* `total_input_tokens = 62435` equals `input_tokens (4) + cache_creation_input_tokens (560) + cache_read_input_tokens (61871)`, confirming that Claude's three input buckets are mutually disjoint.

---

## 2. `codex` (`codex-rollout.jsonl`)

**Source file:** `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<ts>-<thread-uuid>.jsonl` (append-only rollout JSONL).

**Critical structural findings:**
1. **Two usage-bearing record types per API call:** Codex `0.177.3` emits a `type: "token_usage_record"` line immediately followed (~1 ms later) by a `type: "event_msg"` line with `payload.type === "token_count"`. Their cumulative totals (`thread_token_usage` vs `info.total_token_usage`) and per-call totals (`usage` vs `info.last_token_usage`) are identical on every call (e.g., lines 15 and 16).
2. **`input_tokens` INCLUDES `cached_input_tokens`:** On call #5 (lines 15–16), `input_tokens = 18636`, `cached_input_tokens = 18492`, `cache_write_input_tokens = 0`, `output_tokens = 5`, and `total_tokens = 18641` (`18636 + 5 = 18641`). Therefore:
   - **Fresh (non-cached) input** = `input_tokens - cached_input_tokens` (`18636 - 18492 = 144`).
   - Unlike Claude Code and Pi, **do NOT treat Codex `input_tokens` as disjoint from `cached_input_tokens`** when normalizing into `TaskTokenLedger` (`input` vs `cacheRead`).
3. **`output_tokens` INCLUDES `reasoning_output_tokens`** (explicitly flagged by `last_usage_includes_reasoning: true` on `event_msg:token_count`).

| Record / Field Path | Type | Scope | Meaning | Shown in Captured Record |
| --- | --- | --- | --- | --- |
| `session_meta.payload.cli_version` | string | Session | Codex CLI version that wrote the rollout. | `codex-rollout.jsonl:1` (`"0.177.3"`) |
| `turn_context.payload.model` | string | Per turn | Model active for the turn (`turn_id` links to `task_started`/`token_usage_record`). | `codex-rollout.jsonl:14` (`"gpt-6.3-astra"`) |
| `event_msg` (`payload.type === "token_count"`): | | | Legacy/existing daemon-read token event (emitted once per API call; `info` may be `null` before first call on some builds). | `codex-rollout.jsonl:5,7,9,11,16` |
| `payload.info.total_token_usage.input_tokens` | integer | **Cumulative (thread)** | Cumulative total input tokens across the rollout thread (**includes** `cached_input_tokens`). | `codex-rollout.jsonl:11` (`71797`) → `:16` (`90433`), delta `18636` |
| `payload.info.total_token_usage.cached_input_tokens` | integer | **Cumulative (thread)** | Cumulative cached input tokens across the rollout thread (subset of `input_tokens`). | `codex-rollout.jsonl:11` (`62637`) → `:16` (`81129`), delta `18492` |
| `payload.info.total_token_usage.cache_write_input_tokens` | integer | **Cumulative (thread)** | Cumulative cache-write input tokens across the rollout thread. | `codex-rollout.jsonl:16` (`0`) |
| `payload.info.total_token_usage.output_tokens` | integer | **Cumulative (thread)** | Cumulative output tokens across the rollout thread (**includes** `reasoning_output_tokens`). | `codex-rollout.jsonl:11` (`197`) → `:16` (`202`), delta `5` |
| `payload.info.total_token_usage.reasoning_output_tokens` | integer | **Cumulative (thread)** | Cumulative reasoning-token subset of `output_tokens`. | `codex-rollout.jsonl:16` (`0`) |
| `payload.info.total_token_usage.total_tokens` | integer | **Cumulative (thread)** | Cumulative `input_tokens + output_tokens`. | `codex-rollout.jsonl:11` (`71994`) → `:16` (`90635`), delta `18641` |
| `payload.info.last_token_usage.*` | object | **Per-call** | Same 6 token fields for the single most recent API call; equals consecutive `total_token_usage` delta. | `codex-rollout.jsonl:16` (`input: 18636, cached: 18492, output: 5`) |
| `payload.info.last_usage_includes_reasoning` | boolean | Per-call | Confirms `output_tokens` already includes `reasoning_output_tokens`. | `codex-rollout.jsonl:16` (`true`) |
| `payload.info.model_context_window` | integer | Per-call | Context window size in tokens (used for context pressure, not spend). | `codex-rollout.jsonl:16` (`258400`) |
| `token_usage_record`: | | | Structured per-call + per-turn + per-thread record emitted right before each `token_count`. | `codex-rollout.jsonl:4,6,8,10,15` |
| `payload.response_id` | string | Per API call | Unique provider response ID (deduplication key). | `codex-rollout.jsonl:15` (`"resp_redacted_05"`) |
| `payload.turn_id` | string | Per turn | Identifies the user turn (changes from `...01` on lines 4–10 to `...02` on line 15). | `codex-rollout.jsonl:10` vs `:15` |
| `payload.model` | string | Per API call | Model ID for this specific call. | `codex-rollout.jsonl:15` (`"gpt-6.3-astra"`) |
| `payload.usage.*` | object | **Per-call** | Exact 6-field usage for this single API call (matches `token_count.payload.info.last_token_usage`). | `codex-rollout.jsonl:15` |
| `payload.turn_token_usage.*` | object | **Cumulative (turn)** | Running sum within `turn_id`; resets to `usage` at the start of a new turn (line 15 resets from `71797` to `18636`). | `codex-rollout.jsonl:10` vs `:15` |
| `payload.thread_token_usage.*` | object | **Cumulative (thread)** | Running sum across the entire rollout thread (matches `token_count.payload.info.total_token_usage`). | `codex-rollout.jsonl:15` (`90433`) |

*Window boundary note for U7b:* Taking `last.total_token_usage - baseline.total_token_usage` (where `baseline` is the last `token_count` strictly before the window start, or `{0}` if none existed) captures multi-call turns cleanly **and** equals the sum of per-call `token_usage_record.payload.usage` inside the window (`71797 -> 90433` delta = `18636`, matching line 15 `usage.input_tokens = 18636`).

---

## 3. `pi` (`pi-session.jsonl` and `pi-usage-entries.json`)

**Sources:**
1. **SQLite `pi_usage_entries`** (`<OPENRIG_HOME>/openrig.sqlite`, migrations `107_pi_usage_entries.ts` & `108_pi_usage_charges.ts`, populated automatically by `pi-runner` / `pi-tui-runner` when daemon setting `usage.pi_cost_facts = true`): captured in `pi-usage-entries.json`.
2. **Pi persisted session v3 JSONL** (`<OPENRIG_HOME>/state/pi/<seat>/sessions/<ts>_<session-id>.jsonl`, parsed by `extractPiUsageFacts` in `packages/daemon/src/domain/provider/pi/pi-usage-facts.ts`): captured in `pi-session.jsonl`.

**Verified 1:1 parity:** Every assistant entry in `pi-session.jsonl` (`entry_06`, `entry_09`, `entry_11`) landed verbatim as a row in `pi_usage_entries` (`id` 1, 2, 3) with identical `entry_id`, `entry_timestamp`, `provider`, `model`, `api`, `response_id`, `stop_reason`, and all four token counts.

**Unit semantics:** On entry #3 (`pi-session.jsonl:11`, `pi-usage-entries.json:51-73`), `input = 417`, `output = 56`, `cacheRead = 6428`, `cacheWrite = 0`, `totalTokens = 6901` (`417 + 56 + 6428 + 0 = 6901`). Therefore `input` **excludes** `cacheRead` and `cacheWrite`. On entry #1 (`pi-session.jsonl:6`), `input (5749) + output (127) + cacheRead (0) + cacheWrite (0) = totalTokens (5876)` while `reasoning = 39`, confirming `reasoning` is a subset of `output` (and is not a separate column in `pi_usage_entries`).

### 3a. SQLite `pi_usage_entries` (`pi-usage-entries.json`)

| Column | Type | Scope | Meaning | Shown in Captured Record |
| --- | --- | --- | --- | --- |
| `pi_session_id` | string | Session | Pi v3 session UUID; paired with `entry_id` as `UNIQUE (pi_session_id, entry_id)`. | `pi-usage-entries.json:52` |
| `entry_id` | string | Per API call | Unique persisted Pi entry ID (deduplication key). | `pi-usage-entries.json:53` (`"entry_11"`) |
| `entry_timestamp` | ISO-8601 string | Per API call | UTC timestamp stamped by Pi on the persisted entry; use for window filtering (prefer over `recorded_at`, which reflects async POST arrival). | `pi-usage-entries.json:55` (`"2026-12-14T12:45:03.354Z"`) |
| `kind` | enum string | Per entry | One of `'assistant'`, `'usage'`, `'tool_result'`, `'compaction'`, `'branch_summary'`. | `pi-usage-entries.json:56` (`"assistant"`) |
| `provider`, `model`, `api` | string \| null | Per entry | Provider ID, model ID, and Pi wire API (`"openai-completions"`, etc.). | `pi-usage-entries.json:58-59,71` (`"omlx"`, `"Qwen4-35B-A3B-oQ4e-mtp"`, `"openai-completions"`) |
| `input_tokens` | integer | **Per-call** | Uncached input tokens (**excludes** `cache_read_tokens` and `cache_write_tokens`). | `pi-usage-entries.json:60` (`417`) |
| `output_tokens` | integer | **Per-call** | Output tokens (**includes** reasoning tokens). | `pi-usage-entries.json:61` (`56`) |
| `cache_read_tokens` | integer | **Per-call** | Prompt tokens served from cache (disjoint from `input_tokens`). | `pi-usage-entries.json:62` (`6428`) |
| `cache_write_tokens` | integer | **Per-call** | Prompt tokens written to cache (disjoint from `input_tokens`). | `pi-usage-entries.json:63` (`0`) |
| `cost_total` | real \| null | **Per-call** | Pi's catalog-priced USD estimate (`0` for local unpriced `omlx`; `null` when absent — never zero-fill). | `pi-usage-entries.json:64` (`0`) |
| `stop_reason` | string \| null | Per entry | Stop reason (`"toolUse"`, `"stop"`, `"error"`, `"aborted"`). | `pi-usage-entries.json:65` (`"stop"`) |
| `origin` | `'own' \| 'inherited' \| 'unknown'` | Per entry | Filter to `origin = 'own'` to exclude history copied from a forked parent session. | `pi-usage-entries.json:66` (`"own"`) |
| `seat_session`, `occupant_generation` | string | Seat | Seat session name and launch generation UUID scoping the occupant. | `pi-usage-entries.json:67,69` |
| `response_id` | string \| null | Per API call | Provider response ID recorded by Pi. | `pi-usage-entries.json:72` (`"chatcmpl-redacted-03"`) |

### 3b. Raw Pi Session v3 JSONL (`pi-session.jsonl`)

| Field Path | Type | Scope | Meaning | Shown in Captured Record |
| --- | --- | --- | --- | --- |
| `type` / `message.role` | `"message"` / `"assistant"` | Per API call | Persisted assistant entry carrying `message.usage`. | `pi-session.jsonl:6,9,11` |
| `id` / `parentId` / `timestamp` | string | Per entry | Entry ID, parent link, and ISO-8601 UTC timestamp (mapped 1:1 to `pi_usage_entries`). | `pi-session.jsonl:11` (`"entry_11"`, `"entry_10"`) |
| `message.usage.input` | integer | **Per-call** | Uncached input tokens (`-> input_tokens`). | `pi-session.jsonl:11` (`417`) |
| `message.usage.output` | integer | **Per-call** | Output tokens (`-> output_tokens`; includes `reasoning`). | `pi-session.jsonl:11` (`56`) |
| `message.usage.cacheRead` | integer | **Per-call** | Cache-read input tokens (`-> cache_read_tokens`). | `pi-session.jsonl:11` (`6428`) |
| `message.usage.cacheWrite` | integer | **Per-call** | Cache-write input tokens (`-> cache_write_tokens`). | `pi-session.jsonl:11` (`0`) |
| `message.usage.reasoning` | integer | **Per-call** | Reasoning subset of `output` (present in JSONL, not persisted in `pi_usage_entries`). | `pi-session.jsonl:6` (`39`), `:9` (`111`), `:11` (`0`) |
| `message.usage.totalTokens` | integer | **Per-call** | `input + output + cacheRead + cacheWrite`. | `pi-session.jsonl:11` (`6901`) |
| `message.usage.cost.{input,output,cacheRead,cacheWrite,total,totalFromProvider}` | numbers / bool | **Per-call** | Pi catalog-priced cost breakdown (`total -> cost_total`; `totalFromProvider: false` when catalog-estimated or local). | `pi-session.jsonl:11` |

---

## 4. Measured Per-Run Token Baseline (for U7e Budget & Ceiling Sizing)

Measured from the single private-instance run per runtime (`"Reply with exactly one word: OK"`). Normalized columns follow the `TaskTokenLedger` convention (`input` = uncached input, `cacheRead` = cached input, `cacheWrite` = cache creation, `output` = total output including thinking/reasoning; reported separately, never summed into one invented number):

| Runtime & Model | Scope | Calls (`turns`) | Uncached `input` | `output` | `cacheRead` | `cacheWrite` | Notes |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `claude-code` (`claude-opus-5-5`) | Trivial prompt only | 1 | 4 | 37 | 61,871 | 560 | `msg_redacted_03` (`output` includes 33 thinking) |
| `claude-code` (`claude-opus-5-5`) | Fresh seat boot + trivial prompt | 3 | 8 | 393 | 108,513 | 43,359 | Startup identity + probe (`usage_samples` estimate `$0.3765`) |
| `codex` (`gpt-6.3-astra`) | Trivial prompt only | 1 | 144 | 5 | 18,492 | 0 | Raw `input_tokens = 18,636` = `144` uncached + `18,492` cached |
| `codex` (`gpt-6.3-astra`) | Fresh seat boot + trivial prompt | 5 | 9,304 | 202 | 81,129 | 0 | Raw `input_tokens = 90,433` = `9,304` uncached + `81,129` cached |
| `pi` (`omlx/Qwen4-35B-A3B-oQ4e-mtp`) | Trivial prompt only | 1 | 417 | 56 | 6,428 | 0 | Local `omlx` (`cost_total = 0`) |
| `pi` (`omlx/Qwen4-35B-A3B-oQ4e-mtp`) | Fresh seat boot + trivial prompt | 3 | 6,853 | 529 | 12,173 | 0 | Local `omlx` (`cost_total = 0`) |

### Key Takeaways for U7b (`TaskTokenLedger`) & U7e (Budget Ceiling)
1. **Fresh-seat boot dominates trivial-turn spend:** Booting a fresh scratch rig seat consumes ~150k total context tokens on `claude-code` (43k cache-write + 108k cache-read), ~90k on `codex`, and ~19k on `pi` before a real multi-step builder task even runs. U7b's `[windowStart, windowEnd]` slicing cleanly separates task spend from seat-boot overhead (and U7e's budget ceiling should account for both boot + task turns when spinning fresh scratch rigs per arm).
2. **Every runtime has one non-obvious gotcha now pinned by fixture:**
   - `claude-code`: deduplicate by `message.id` (take last block per call) and ignore `model === "<synthetic>"`.
   - `codex`: subtract `cached_input_tokens` from `input_tokens` so `input` is uncached input across all three runtimes; support `event_msg:token_count` delta (and/or `token_usage_record` per-call sum) and return `"unmeasured"` if `info` or any required integer field is missing/null.
   - `pi`: require `usage.pi_cost_facts = true` on the private eval daemon, filter `pi_usage_entries` by `origin = 'own'` and `entry_timestamp` inside `[start, end]`, and keep `null` `cost_total` as unmeasured (never zero-fill).
