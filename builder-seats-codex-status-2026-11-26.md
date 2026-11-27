# Builder seats to Codex: status 2026-11-26

## Follow-up 2026-11-27

- The builder changes merged into published `main` at `93a2ba61ae24683644f4c4b78200ffb0362db74e`. Both stu and sparky point their current agents release at that SHA. On stu, the daemon's spec catalog resolves `jims-team` to that release, whose `build.impl` declares pi, `openai-codex/gpt-6-luna:medium`, and `contextWindow: 820000`.
- The live inventory on stu lists three implementation seats, correcting the count of four below. They are `build-impl@cel-identity`, `build-impl@eztrack`, and `build-impl2@eztrack`. Each reports pi with `openai-codex/gpt-6-luna:medium`. All three UX seats still report Claude Code.

Later on November 27, `build-impl2@cel-identity` and `build-impl3@cel-identity` were added on native Codex. Both reached startup-ready, with the original implementation seat's delegation and review edges, 11 model-visible skills including four Codex built-ins, and zero enabled MCP servers. The cel-identity CoS received the backend-only staffing direction over HC. The eztrack CoS and the OpenRig CoS on Sparky received the primary eztrack UX cutover plan over HC.

- The idle `build-impl2@eztrack` seat moved from Pi to native Codex in its existing workspace. It reached startup-ready, the rig edge list matched the pre-change list, and its profile had zero enabled MCP servers. The eztrack CoS received the cutover and readiness updates over HC. `build-ux@eztrack` was still on Claude Code with an unsent draft after its test runs and handover finished.
- All three live native Codex seats on stu displayed GPT-6.1 Terra with medium reasoning, and both model and effort were saved per seat for managed continuations. The laptop inventory was unavailable. The proposed shared defaults remain implementation, QA, DevOps, and screen review on native Codex, and Chief of Staff, architecture, and security on Claude Code, with UX configurable by rig. No shared spec change was made in this session.
- Codex 0.172.0 used a native question modal in a disposable OpenRig-managed seat in Plan mode and with `features.default_mode_request_user_input = true` in Default mode. HC detected each as a blocked question and accepted a manual answer. OpenRig still reported running. The daemon's timeout and audit policy at `e49450fdf` accepts Claude seats only. The test rig was stopped and archived.
- Codex overwrote the HC terminal title with activity and task text. In a disposable HC terminal, writing the canonical title via OSC 2 before launching Codex with `-c 'tui.terminal_title=[]'` preserved it through a full turn. Sparky's OpenRig CoS received the launcher request. The launcher itself was not changed here.

Host: stu (Jim's Mac Studio). Written by the openrig operator session.

On stu, every impl builder seat now runs pi with openai-codex, and the ux and arch seats are still on Claude. The shared spec change is tested but not yet released. Moving the ux seats to native Codex with a simulator MCP server was stopped partway through the pilot.

## Seats now

All four impl seats run pi with `openai-codex/gpt-6-luna:medium` and the 820K context window. Every ux and arch seat is still on Claude Code.

| Rig | Seat | Runtime and model | Changed today |
| --- | --- | --- | --- |
| cel-identity | build-impl | pi, openai-codex, 820K | Moved from Claude Sonnet after a HANDOVER |
| cel-identity | build-ux | Claude Code, Sonnet | Moved to pi, then back to Claude ("keep it ux on claude") |
| cel-identity | build-arch | Claude Code, Opus | No |
| cel-identity | verify-qa2, verify-sec2 | pi, openai-codex, 820K | Re-added: they ran at pi's 272K default |
| eztrack | build-impl | pi, openai-codex, 820K | Forced switch: lost a running shell and 2 UI-test runs (impl-09bt-bat) |
| eztrack | build-impl2 | pi, openai-codex, 820K | Moved from Claude Sonnet when idle |
| eztrack | build-ux, build-ux2 | Claude Code, Sonnet | On hold; both have a HANDOVER.md ready |
| eztrack | build-arch | Claude Code, Opus | No |

Each switch was a `rig remove` followed by a `rig add`, keeping the same id, folder and persona. The seat's conversation did not carry over. Every new pi seat's runner wrote `contextWindow: 820000` into its `models.json`. Both rigs have all 12 edges back.

## Shared spec and publish

The jims-team spec change is on branch `builders-codex` (tip `b762c8b`, 3 commits on `dcfa106`). It is not yet on origin/main.

| Commit | What |
| --- | --- |
| `31605fe` | build.impl on pi with openai-codex and the 820K override. build.ux stays on Claude Code Sonnet. Also adds a Pi runtime note to the engineer persona, updates the CULTURE table and tests, and adds BR battery rows |
| `10bf747` | fix(rig-here): `add-seat --as` carries the spec member's `model_overrides`, so surge pi seats get 820K (MO battery rows) |
| `b762c8b` | Scopes the BR and MO battery rows to their killers' test files |

Evidence, from a scratch clone at `b762c8b` on Sparky: the full suite passed (1779 tests, OK), and the mutation battery `BR- MO-` passed (18 rows, 0 bad, controls survived, real tree untouched). Logs are in `sparky:/tmp/builders-codex.KfaU/suite3.log` and `battery3.log`.

Two things block the release:

- **Waiting on Sparky's openrig CoS.** Sparky's `~/Work/agents` main has its own unpublished commits, so the branch went to exec-cos@openrig to merge and release. It merges with no conflicts. My handoff message is held by Sparky until that seat's next turn boundary; it has been mid-turn all afternoon.
- **Until it ships, the spec and live seats differ.** The spec on stu and Sparky still says impl runs Sonnet. That affects only seats created from the spec; the live pi impl seats keep their runtime. The pi impl seats also lack the persona's Pi note.

stu's own release was 374 commits behind (`e7b6f29` from 2026-11-23). I deployed origin/main `dcfa106` on stu with that release's own `deploy.sh --expect`. Nothing was linked, removed or refused.

## UX seats to Codex

### Duo simulator diagnosis, 2026-11-27

- Reproduced the screenshot failure on `pool-duo-3` with XcodeBuildMCP 2.7.0. Its installed screenshot implementation calls `simctl io <UDID> screenshot` without a display selector. Adding `--display=primary` captured the 1398 × 2034 cover screen, and `--display=primary-1` captured the 2007 × 2853 inner screen. The eztrack lease guard exports the allocated simulator as `EZTRACK_UI_TEST_POOL_UDID`.
- The tap failure matches [MobileBuildMCP issue #537](https://github.com/getsentry/MobileBuildMCP/issues/537) and [AXe issue #74](https://github.com/cameroncooke/AXe/issues/74). Upstream traced successful tap commands on the unfolded Duo to input routed to the cover touchscreen. [MobileBuildMCP issue #575](https://github.com/getsentry/MobileBuildMCP/issues/575) tracks adopting AXe 2 and handling the active display.
- Standalone AXe 2.2.0 verified coordinate taps in `--input-mode selected` on both displays using disposable Duos on the pool runtime. On the closed Duo, tapping General revealed About. On a separate unfolded Duo, tapping About revealed Model Name and iOS Version. The tap receipts named displays 1 and 3 respectively. A label-based tap was refused on the cover, and accessibility reads needed retries immediately after launch. The tested route uses the coordinates of a uniquely identified row in a fresh accessibility snapshot. XcodeBuildMCP integration remains unverified.
- A disposable Duo on the pool runtime launched Settings, but `snapshot_ui` timed out establishing its remote automation session immediately after boot, so this probe did not reach a tap. The disposable simulator was cleaned up.

Pi cannot give the ux seats a browser or simulator MCP through OpenRig. Native Codex can, through the fork's per-seat `mcp_servers`.

- **Pi.** pi 1.5 has MCP built in (`pi mcp`). OpenRig's pi runner, though, drives pi through its SDK with a per-seat agent folder, and none of the fork's MCP checks (pinning, trust, audit) apply. So it is an untested side route.
- **Codex.** A seat declares the server under `mcp_servers` in the spec and switches it on with `rig seat set-mcp <seat> <server> on`, which reads the published spec. The rules: the seat must be a spec member; its runtime, `agent_ref` and profile must match the spec exactly; and `rig add` cannot carry `mcp_servers`.
- **Simulator access on pi without MCP.** From pi's bash, `simctl`, `xcodebuild` and eztrack's `ui-test-host-guard.sh` all work. verify-ops@eztrack, itself a pi seat, was holding a simulator slot during the test.

The pilot used XcodeBuildMCP 2.7.0 (getsentry), installed at `/opt/homebrew/bin/xcodebuildmcp`. Its tap and typing tools only appear with a project config at `<cwd>/.xcodebuildmcp/config.yaml` (`schemaVersion: 1`, `sentryDisabled: true`, `enabledWorkflows: [simulator, ui-automation]`). With that config it lists 36 tools.

| Test | iPhone Duo (two screens, the eztrack pool type) | iPhone 18 Pro (temporary sim, deleted after) |
| --- | --- | --- |
| Codex loads the server via `-c mcp_servers.*` | not run | works |
| boot_sim | works | works |
| snapshot_ui (UI tree) | works once warm; times out right after boot | works once warm; times out right after boot |
| tap | reports success but nothing happens | works: opened Settings, then General |
| screenshot | fails: "Cannot choose between 2 displays" | works |

The eztrack pool sims are Duos (`pool-duo-2`, `pool-duo-3`), so XcodeBuildMCP's taps and screenshots do not work on them yet. `simctl io <sim> screenshot --display=1` does work from bash.

Codex was not logged in on stu. Jim logged in during the pilot (`codex login status`: "Logged in using ChatGPT").

## Problems found and fixed today

- **`rig remove` drops a seat's edges.** I restored them with `rig edge add` after every swap. cel-identity lost 7 on its first two swaps.
- **`rig-here add-seat` dropped `model_overrides`.** Surge pi seats ran at 272K. The fix is in `10bf747`, and the live qa2 and sec2 were re-added with 820K.
- **stu's agents release was stale.** It is now deployed at `dcfa106`.
- **My mutation battery rows were unscoped**, so each row ran all 1779 tests (estimated 3–4 hours). After scoping, the whole run took about 55 minutes.

## Open items

- [x] `builders-codex` (`b762c8b`) merged and released at `93a2ba61ae24683644f4c4b78200ffb0362db74e`.
- [ ] Decide how eztrack ux reaches the simulators: XcodeBuildMCP on single-screen iPhone sims, a fix or upstream report for the two-screen Duo, or bash-only `xcodebuild` on Codex or pi.
- [ ] If eztrack build-ux goes to Codex: declare `xcodebuildmcp` on the spec's ux member (`runtime: codex`), re-add the seat with the spec's own `local:` agent_ref, and put `.xcodebuildmcp/config.yaml` in its workspace. Then run `rig seat set-mcp build-ux@eztrack xcodebuildmcp on` and relaunch. build-ux2 stays on Claude, because `set-mcp` refuses a surge seat that the spec doesn't declare.
- [ ] cel-identity ux pilot: Codex with Chrome DevTools MCP (chosen), not started.
- [ ] Unverified: why decision 73 moved every Codex seat to pi on 2026-11-02. The commit gives no reason. The answer would show whether Codex seats hit that problem again.
- [ ] Unverified: which Codex model the Codex ux seats should run.
