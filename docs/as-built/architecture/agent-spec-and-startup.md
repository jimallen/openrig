---
kind: as-built
title: Agent/Rig Spec, Resolution, Startup, Identity
status: active
topics: [specification-and-bundles, agent-runtime]
domains: [engineering-advisor, operating-advisor]
applies-when: |
  Need to know the canonical AgentSpec/RigSpec/pod-aware reboot types, how
  profile resolution and additive startup layering work, the StartupOrchestrator
  pre-launch-vs-interactive delivery split, or how whoami/materialize
  resolve and preserve identity.
siblings: [daemon-core.md, adapters-and-runtimes.md, lifecycle-snapshot-restore.md, packaging-bootstrap-bundles.md]
prerequisite-reads: [../README.md, daemon-core.md]
last-verified-against-source: 200b879fb08744eae1d28a943d27789e9e08bab3
last-updated: 2026-11-24
---

# Agent/Rig Spec, Resolution, Startup, Identity

How the daemon turns authored YAML specs into a resolved, projected, launched,
and identity-addressable topology. The spec-and-startup contract: parse →
resolve → project → deliver pre-launch files → persist replay context → launch
→ wait → deliver post-launch files.

> Verified against source at release-7 `200b879fb08744eae1d28a943d27789e9e08bab3` (2026-11-24; workspaces-zxwr re-checked every `file:line` citation and bare
> `:NNN` reference below at that one commit and reran both proof commands). `domain/…` and `routes/…` paths
> are under `packages/daemon/src/`; a bare file name such as
> `rigspec-schema.ts:168` is in `packages/daemon/src/domain/`. Each count sits
> beside the command that produces it; run the command from the repository
> root, in bash or zsh (plain `sh` does not expand the `{a,b}` path list, and the
> hono count would then read a vacuous 0), to refresh it.

## 1. Canonical spec and topology types

- **AgentSpec** (`agent-manifest.ts:24`) — parsed from `agent.yaml`
  (`agent-resolver.ts:211`). Owns imports, defaults, startup, resources, and
  profiles. Canonical parse/normalize/validate is `domain/agent-manifest.ts`.
- **RigSpec** (`types.ts:1007`) — canonical pod-aware rig topology. Uses
  `version: "0.2"` and `pods[]`; owns cross-pod `edges[]`, rig-level startup
  overlays, and `cultureFile`, plus the optional `summary`, `permissionPolicy`,
  `nonInterruptive`, `managedBlocks`, `docs`, `services` and `workspace` fields.
  An authored `non_interruptive` must be a boolean (`rigspec-schema.ts:231`) and
  sets the rig's saved non-interruptive choice at instantiation unless an
  explicit launch option is given (`rigspec-instantiator.ts:1520`).

  `version` is the spec-schema version, not the package version. It is not a
  code constant: `RigSpecSchema.validate` requires only a non-empty string
  (`rigspec-schema.ts:168`) and `RigSpecSchema.normalize` carries the authored
  value through (`rigspec-schema.ts:312`). `"0.2"` is the canonical authored
  value, and the pod-aware exporter writes it (`rigspec-exporter.ts:254`).

- **RigServicesSpec** (`types.ts:1058`) — optional `services` block on a
  pod-aware RigSpec. Shipped kind is Compose-backed env management
  (`kind: "compose"`) with `composeFile`, `projectName?`, `profiles?`,
  `downPolicy?`, `waitFor?`, `surfaces?`, `checkpoints?`.
- **RigSpecPod** (`types.ts:963`) — pod-local bounded context with
  `members[]`, pod-local `edges[]`, pod startup, optional continuity policy.
- **RigSpecPodMember** (`types.ts:872`) — member-level runtime/startup
  surface: `agentRef`, `profile`, `runtime`, `model?`, `effort?`, `cwd`, `restorePolicy?`,
  member startup overlays (`startup?`), plus `label?`, `codexConfigProfile?`,
  `role?`, `permissionPolicy?`, `compactionStrategy?`, `mechanic?`,
  `sessionSource?` and `starterRef?`.
- **Pod** (`types.ts:19`) — persisted DB entity for a pod.
- **ContinuityState** (`types.ts:29`) — persisted live continuity row keyed by
  `podId + nodeId` (`PRIMARY KEY (pod_id, node_id)`,
  `packages/daemon/src/db/migrations/014_agentspec_reboot.ts:24`).

## 2. Execution and projection types

Restore/snapshot types are detailed in `lifecycle-snapshot-restore.md`; the
spec/projection types live here.

- **ResolvedNodeConfig** (`profile-resolver.ts:34`) — output of profile
  resolution. Carries effective runtime/model/effort/cwd, narrowed restore policy,
  selected resources, layered startup block, resolved spec identity, and the
  resolved compaction strategy, continuity mechanic, lifecycle, activity and
  skill loadout.
- **ProjectionPlan** (`projection-planner.ts:43`) — runtime projection plan for
  a node: runtime, cwd, projection entries, startup block, diagnostics,
  conflict/no-op classifications.
- **RuntimeAdapter** (`runtime-adapter.ts:248`) — the five-method contract
  (adapter detail in `adapters-and-runtimes.md`): `listInstalled(binding)`
  (`runtime-adapter.ts:258`), `project(plan, binding)` (`:261`),
  `deliverStartup(files, binding, sendInteractiveText?)` (`:266`),
  `launchHarness(binding, opts)` (`:276`), `checkReady(binding)` (`:282`). The
  interface also declares an optional `claudeManagedLaunch` property (`:250`)
  and an optional method, `skillTargetPath?(...)` (`:255`). Required methods:
  **5**
  (`sed -n '/^export interface RuntimeAdapter /,/^}/p' packages/daemon/src/domain/runtime-adapter.ts | grep -c -E '^  [a-zA-Z]+\('`).
- **HarnessLaunchResult** (`runtime-adapter.ts:123`) — returned by
  `launchHarness`: either `{ ok: true, resumeToken?, resumeType?,
  appliedLaunch? }` or `{ ok: false, error, recovery?, evidence? }`, where
  `recovery` is `"retry_fresh"` or `"attention_required"` (`:119`).
- **StartupOrchestrator** (`startup-orchestrator.ts:270`) — drives the full
  startup sequence (§4 below).

## 3. Parsing, validation, resolution pipeline

All of the files below are under `packages/daemon/src/domain/`, and none of
them imports Hono: **0**
(`git grep -l '"hono' -- packages/daemon/src/domain/{agent-manifest,rigspec-schema,rigspec-codec,startup-validation,path-safety,spec-validation-service,spec-review-service,agent-resolver,agent-preflight,profile-resolver,startup-resolver,projection-planner}.ts | wc -l`).

**Parse / validate:**

- `agent-manifest.ts` — canonical AgentSpec parse/normalize/validate.
- `rigspec-schema.ts` — dual-format RigSpec validation.
- `rigspec-codec.ts` — dual-format YAML codec.
- `startup-validation.ts` — shared startup-block validation.
- `path-safety.ts` — shared relative-path safety checks.
- `spec-validation-service.ts` — pure raw-YAML validation helpers.
- `spec-review-service.ts` — daemon-owned structured review model for
  RigSpec/AgentSpec YAML, incl. topology preview, provenance state, managed-app
  services metadata (`waitFor`, `surfaces`, `composePreview`).

**Resolve:**

- `agent-resolver.ts` — resolves `agent_ref`, imports, collision metadata.
- `agent-preflight.ts` — single-agent resolution/preflight.
- `profile-resolver.ts` — applies defaults, profile uses, resource selection,
  startup layering, restore-policy narrowing.
- `startup-resolver.ts` — additive startup layering.
- `projection-planner.ts` — runtime resource projection planning.

## 4. Startup orchestration (the spec-startup contract)

`StartupOrchestrator.startNode` (`startup-orchestrator.ts:332`, a thin wrapper
over `startNodeWithWarnings`, `:345`) drives, in source order: apply the seat's
permission selection and the rig's non-interruptive setting to the binding
(`NativePermissionStore.apply`, `:351`; `:360`) → mark pending (`:387`) and
select the startup proof (`:391`) → project resources (`:403`) → deliver
pre-launch files (`:444`) → persist startup context (`:459`) → launch harness,
recording any resume token (`:508`, `:532`) → wait for ready (`:613`) → deliver
the session identity prompt and interactive files (`:706`, `:755`) → execute
`after_files` then the remaining `after_ready` actions (`:783`, `:790`; see
the resume preload below) → check readiness
again and, for a Claude resume, that the launched session agrees with the
requested token (`:800`–`825`) → mark ready (`:828`). The class doc comment
(`startup-orchestrator.ts:250`–`269`) lists ten steps; the code persists the
startup context before the harness launch.

**Pre-launch vs interactive delivery split** — the load-bearing seam:

- Pre-launch (filesystem, before harness boot): `guidance_merge`,
  `skill_install` (`startup-orchestrator.ts:256` — "Deliver pre-launch files
  (guidance_merge, skill_install → filesystem)"; delivered at `:444`). Any
  file that is not `send_text` is delivered here.
- Post-launch (TUI, after harness is ready): `send_text`
  (`startup-orchestrator.ts:259`–`260`; held for post-launch and delivered after
  readiness at `:755`). Rebuild artifacts are put in front of these files.
- **Fresh launch:** the builtin `session_identity` action
  (`rigspec-instantiator.ts:3233`) is sent as one turn together with the first
  `send_text` file (`deliverInitialSessionPrompt`, `startup-orchestrator.ts:1031`).
- **Resume, fork or rebuild:** applicable `after_ready` `send_text` actions are
  sent ahead of the first `send_text` file as one turn.

The orchestrator persists replay context for future restores (consumed by
`lifecycle-snapshot-restore.md`): the projection entries, resolved startup
files, startup actions and runtime go to `node_startup_context`
(`startup-orchestrator.ts:459`), and a resume token returned by the launch is
written to the session row (`writeResumeToken`, `:532`).

**Checked startup text (Claude Code).** Interactive text for a Claude seat goes
through `sendInteractiveText` (`:1145`): paste, wait 200 ms, press Enter, wait
200 ms, then read 200 lines of the pane. `inspectStartupStagedText`
(`startup-submission-evidence.ts:41`) classifies the composer as clear, staged
or unverified. While the composer shows Claude's own collapsed-paste label for
this text (`startupOwnCollapsedPaste`, `:54`), `settleOwnPaste`
(`startup-orchestrator.ts:1313`) looks again, up to 25 times 200 ms apart,
without pressing anything. Text still staged gets one guarded Enter-only retry
(`:1219`), and then a "press Enter in that pane" warning (`:1227`). An
unverified or staged result is a warning, never a startup failure, and is
reported in a `submission` block on `node.startup_ready` and on the result.

**Startup proof.** A seat can be `ready` without being oriented.
`resolveStartupProof` (`startup-resolver.ts:81`) selects the last applicable
authored `startup_proof` action; the default is none. For a fresh launch on a
non-terminal runtime in `authenticated` mode, the orchestrator issues a
challenge after readiness (`issueStartupChallenge`, `startup-proof.ts:92`),
recorded as `node.startup_challenged` with a hash of the resolved startup files.
The expected answer is derived from the challenge and that hash
(`computeExpectedAnswer`, `:55`) and is never stored. The challenge text is
appended to the identity prompt, or sent on its own when there is no identity
action (`startup-orchestrator.ts:714`). On Claude, a short proof instruction
line (`STARTUP_PROOF_INSTRUCTION_LINE`, `startup-proof.ts:65`) is sent only
after the startup prompt was confirmed submitted (`sendProofInstruction`,
`startup-orchestrator.ts:1128`). The seat answers with
`rig startup-proof submit --challenge-id … --answer …`
(`packages/cli/src/commands/startup-proof.ts:96`), which posts to the activity
hook route (`routes/activity.ts:532`); `verifyStartupProof`
(`startup-proof.ts:135`) records `node.startup_proof_verified` or
`node.startup_proof_rejected`. Orientation status is derived from those events
(`startup-proof.ts:264`), never from `startup_status`. Other fresh launches (no
proof selected, or a terminal runtime) record `node.startup_proof_skipped`
(`startup-orchestrator.ts:605`); resume, fork and rebuild keep the existing proof
history.

**Fresh context pending and `rig seat continue`.** When a fresh launch stops at
a native prompt before its context is delivered, `fail()` (`:941`) marks the
failure `freshContextPending` and adds "run: rig seat continue <session>",
or, when the seat's terminal is observed gone (`terminalGone`: `hasSession` is false, as after a runner
that exited), the fresh relaunch `freshSeatLaunchCommand` names (workspaces-dln: continue then refuses
`binding_changed`).
`canContinueFresh` (`:856`, using `hasPendingFreshStartup`, `:80`) allows
continuation only while that failure is the occupant's latest startup event.
`continueFreshStartup` (`seat-lifecycle-service.ts:1256`) re-checks the binding,
pane and runtime, then runs startup again on the same conversation without
relaunching the harness. It is reached by `rig seat continue`,
`POST /api/seat/continue/:seatRef` and the per-seat startup route's `continue`
action (`routes/startup.ts:191`).

**Startup layering is additive and ordered** (`resolveStartup`,
`startup-resolver.ts:15`–`22`): (1) agent base, (2) profile, (3) rig culture
file, (4) rig startup, (5) pod startup, (6) member startup, (7) operator debug
append. Files and actions are concatenated in that order with no
deduplication (`startup-resolver.ts:24`). This is the spec-startup contract's
invariant; the cross-cutting architecture rules are collected in
`architecture-rules-and-event-system.md`.

The launch path takes only the actions from `resolveStartup`. It builds the
startup *file* chain itself (`buildResolvedStartupFiles`,
`rigspec-instantiator.ts:3089`), in this order: agent base, profile, the shipped
`CULTURE-default.md` floor (`:352`), the rig `culture_file`, rig, pod, member,
the shipped `openrig-start.md` (`:3149`), and, for fresh launches when enabled,
the onboarding files (`:3159`). Managed-block guidance is deduplicated, and a
`starter_ref` layer is put in front when a member names one (`:3065`).

**Startup action constraints** (`startup-validation.ts`): startup entries must
be files (`:25`); no shell startup actions (`:65`); action types are
`slash_command`, `send_text` and `startup_proof` (`:7`), and a `startup_proof`
action must be idempotent with a value of `authenticated` or `none` (`:73`);
non-idempotent actions must not apply on restore (`:100`). Retrying a failed
startup is handled as a restore, which is why the orchestrator skips
non-idempotent actions on restore (`startup-orchestrator.ts:1003`,
"retry-as-restore safety"). The exception is
`PodRigInstantiator.retryFirstStart` (`rigspec-instantiator.ts:1269`), which
re-runs a first start that failed at projection, before any harness launch.

**Remote import constraints**: `agent_ref` and AgentSpec imports accept
`local:<relative path>`, `path:<absolute path>`, `shipped:<path relative to the
running install's specs folder>` and `agents-release:<path relative to
~/.agents-release/current>` only, through one grammar (`parseAgentRef`,
`agent-ref-grammar.ts:37`, called at `rigspec-schema.ts:742` and
`agent-manifest.ts:74`); a terminal member uses the `builtin:terminal` sentinel
(`rigspec-schema.ts:714`). A GitHub bundle link takes `local:` and `path:` refs
inside the fetched repository only, and refuses `shipped:` and `agents-release:`
(`packages/cli/src/lib/bundle-source.ts`, `checkGitHubBundleRefs`). Remote
`agent_ref` sources remain unsupported: the grammar rejects any other scheme, so
RigSpec validation rejects them (`rigspec-schema.ts:742`), `rigPreflight` runs
that validation (`rigspec-preflight.ts:336`), and the resolver refuses a remote
import again (`agent-resolver.ts:251`).

## 5. Instantiation, preflight, export

- `runtime-adapter.ts` — adapter contract + bridge types.
- `rigspec-preflight.ts` — dual-stack legacy preflight (`RigSpecPreflight`,
  `rigspec-preflight.ts:33`) plus rebooted `rigPreflight(...)` (`:328`).
- `rigspec-instantiator.ts` — dual-stack `RigInstantiator`
  (`rigspec-instantiator.ts:40`) plus `PodRigInstantiator` (`:531`).
- `rigspec-exporter.ts` — dual-format live rig export to YAML/JSON.
- `pod-repository.ts` — the `PodRepository` port: pod create, read, list (by creation time, or in record order for
  snapshots) and delete; `adapters/sqlite-pod-repository.ts` runs its SQL and mints `createdAt` as `TimeText`.
  `SnapshotCapture` and `WhoamiService` read pods through it. Continuity state is `ContinuityStates`.

`routes/rigspec.ts` is the dual-format seam; a parsed spec with a `pods` array
takes the pod-aware path (`routes/rigspec.ts:95`): validate
(pod-aware → `RigSpecSchema.validate`; legacy → `LegacyRigSpecSchema.validate`),
preflight (`rigPreflight({ rigSpecYaml, rigRoot, … })` vs
`RigSpecPreflight.check(spec)`), import
(`podInstantiator.instantiate(yaml, rigRoot, …)` vs
`RigInstantiator.instantiate(spec)`), export (pod-aware exports canonical
`version: "0.2"` RigSpec; legacy exports flat-node `schemaVersion: 1`,
`rigspec-exporter.ts:118`).

The import validation route delegates to `validateRigSpecImport`
(`routes/rigspec.ts:231–234`, `spec-validation-service.ts:10–19`). The same
helper powers local `rig spec validate` without contacting the daemon
(`packages/cli/src/commands/rig.ts:219–222`); it selects the pod-aware or legacy
validator and distinguishes YAML parse failures from validator exceptions.

## 6. Identity: whoami and materialize

**Whoami resolution** — the daemon owns the truth surface through
`/api/whoami` (`routes/whoami.ts`). `whoami-service.ts:19` declares
`resolvedBy: "node_id" | "session_name"`. The route requires `nodeId` or
`sessionName` (`routes/whoami.ts:20`–`24`). The CLI resolves identity
(`resolveIdentitySource` in `packages/cli/src/commands/whoami.ts`) in this
order: explicit `--node-id` → explicit `--session` → env vars
(`OPENRIG_NODE_ID` / `OPENRIG_SESSION_NAME`, or the legacy `RIGGED_NODE_ID` /
`RIGGED_SESSION_NAME`) → the hc terminal's `openrig.seat` label, read through
`HC_TERMINAL_ID` → failure. A terminal with no such label, a missing or
unreachable hc, or an id that is not an address falls through to the failure.

- Managed seats prefer the projected `OPENRIG_NODE_ID` /
  `OPENRIG_SESSION_NAME`.
- A seat with no such env is found by the seat's hc terminal label.

MCP tool names use a different prefix, `rig_*`
(`packages/cli/src/mcp-server.ts`).

**Materialize**: `POST /api/rigs/import/materialize`
(`routes/rigspec.ts:191`) creates a pod-aware topology without launching
sessions and refuses a legacy spec (`routes/rigspec.ts:205`). Adoption of
existing sessions (`rig bind`, `rig adopt` and the `/api/discovery` routes)
was removed in the hc cutover.

## 7. Specialist rosters

A roster is an authored list of recommended specialist seats, kept outside the
specs. `rig roster list`, `show <id>` and `find <query>`
(`packages/cli/src/commands/roster.ts`) read version-1 roster JSON files from
`<workspace.root>/rosters/` (or `--folder`); they are read-only and need no
daemon route. Each roster names a purpose and a curator, and each member names
a seat, host, capabilities, engagement, `use_when` and `why`. `show` and
`find` add current observations of each member by matching host and seat
against `rig ps --nodes`, read from the configured daemon and again across
registered hosts, and report a gap rather than guessing when no node matches. A roster is a
recommendation, not an assignment or an authority. It is unrelated to the
topology roster a snapshot records (see `lifecycle-snapshot-restore.md`).

## See also

- `daemon-core.md` — createDaemon wiring; the migration/route surface.
- `adapters-and-runtimes.md` — the five-method RuntimeAdapter contract detail.
- `lifecycle-snapshot-restore.md` — snapshot/restore consumes persisted replay
  context.
- `architecture-rules-and-event-system.md` — the cross-cutting architecture
  rules.
- Source roots: `packages/daemon/src/domain/{agent-manifest,rigspec-schema,
  profile-resolver,startup-orchestrator,whoami-service,claim-service}.ts`,
  `packages/daemon/src/routes/{rigspec,whoami}.ts`.
