# Agent Startup Guide

Last validated: 2026-10-05, against main `9b88b118`
Applies to: OpenRig 0.6.8

This guide teaches you how to think about what goes into an agent's startup experience — what files to write, where to put them, and how the layering model delivers them. It is an authoring guide, not a schema reference. For field-level details, see `rig-spec.md` and `agent-spec.md`.

---

## Continue after a native consent prompt

If a fresh Claude seat is waiting at its bypass-permissions warning, review and
answer that warning in the seat's native pane. Unless the rig was launched with
`--non-interruptive` (see [non-interruptive mode](non-interruptive-mode.md)),
OpenRig does not accept it for you, and it never sends configured startup context
into the active dialog. The seat reports `attention_required` and retains that
context for the same occupant.

After accepting, run `rig seat continue <seat>` (or press `c` on the seat in the
TUI, shown while its context is pending). This delivers the pending context
without relaunching Claude, and its first prompt reminds the seat that this is a
fresh conversation and how to find its work. It does not replay a delivery that
already started. A timeout, or a refusal because nothing is pending, reports an
unknown outcome; inspect `rig seat status <seat>` before taking another action.
It is also refused while the prompt is still showing (`attention_required`), or
when the seat's binding or runtime has changed since launch.
Runtime readiness, startup delivery, and orientation proof remain separate;
a missing proof does not block this continuation.

Other fresh-launch prerequisites, such as login or workspace trust, use the same
continuation: resolve the prerequisite in the native pane, then run the displayed
command. `rig ps --nodes` shows it under "Startup details (<seat>)", and
`rig up` and `rig bundle install` print it as "Startup attention (<seat>)":
"After resolving it in <session>, run: rig seat continue <session>".

Continuing delivers the context into the seat's own terminal, so it needs that terminal. When the
launch's runner exited and took its terminal with it, the same places show a fresh relaunch of that
one seat instead: "The seat's terminal has ended, so it cannot be continued; to start this seat
fresh, run: rig seat launch '<seat>' --fresh --reason "<why>"". If the rig was started from a spec
outside a trusted spec root, that launch says so and names `--startup-from stored`.

The attention codes that stop startup this way are `trust_gate`,
`hook_trust_gate`, `update_gate`, `login_required`, `mcp_gate`,
`bypass_consent_gate`, `codex_auth_refusal` and `codex_client_incompatible`.
They are recognized from each harness's English prompt text.

## Two Categories of Startup

Everything an agent receives at boot time falls into one of two categories:

### Category 1: Context Loading

The agent reads markdown files into its context window. This is the **primary mechanism** in OpenRig today and the one you should invest most of your authoring effort in.

Context loading shapes what the agent knows, believes, and is capable of:
- Who it is (role, identity, pod membership)
- How the team works (culture, communication norms, coordination protocols)
- What the project is (codebase context, architecture, domain knowledge)
- What it can do (skills, SOPs, operational procedures)
- What its environment looks like (services, access credentials, tools)

### Category 2: Deterministic Configuration

The rig spec declaratively installs things into the agent's runtime environment:
- Hooks (shipped inside plugins)
- Permissions (`.claude/settings.json` allowlists, approval modes)
- MCPs (Model Context Protocol servers)
- System dependencies (tools, packages)

See the **Current Support Matrix** section at the end of this guide for what is reliable today vs experimental.

**The recommendation:** Put as much of your setup logic as possible into Category 1 (context loading via markdown files). Describe the desired end state in startup files and let the agent handle the configuration. The deterministic path exists in the spec and will become more reliable over time, but for now the context-loading path is the one that works consistently across runtimes.

---

## Context Loading: What Goes Where

### Skills vs Startup Files — The Key Distinction

**Skills** are reusable SOPs. They teach an agent HOW to do something — how to use OpenRig, how to do TDD, how to run a code review, how to operate Vault. Skills transfer across rigs. A skill you write once can be used by any agent in any rig.

**Startup/guidance files** are rig-specific and role-specific. They tell an agent WHO it is, WHAT it's working on, and HOW this particular team operates. They are authored per-rig and often per-pod or per-member.

| Put in a skill when... | Put in a startup/guidance file when... |
|------------------------|---------------------------------------|
| The knowledge is reusable across rigs | The knowledge is specific to this rig or project |
| It teaches a procedure or methodology | It teaches identity, role, or team context |
| It could be useful to any agent of this type | It's only useful to agents in this specific topology |
| Examples: `openrig-user`, `test-driven-development`, `vault-user` | Examples: `role.md`, `CULTURE.md`, `startup/context.md` |

### The Belt-and-Suspenders Pattern for Skills

Skills are delivered to agents through two parallel paths:

1. **Spec declaration:** The agent spec's `resources.skills` + profile `uses.skills` ensures the skill files are projected to the agent's workspace (installed before harness boot)
2. **Startup instruction:** The guidance/startup files tell the agent to actually read and load those skills

Both paths are important. The spec projection ensures the files are physically present. The startup instruction ensures the agent knows to read them. This redundancy is intentional — it handles cases where one path fails.

Example: An implementer agent's startup guidance says "Load the following skills: openrig-user, test-driven-development, systematic-debugging" — AND the agent spec's profile uses those same skill IDs. The agent gets the files from projection and the instruction to read them from guidance.

### The File Types

**Role guidance (`guidance/role.md`)**

Tells the agent who it is and what its responsibilities are:
- Title and primary function
- Specific responsibilities (bulleted list)
- Working rhythm (how the agent operates day-to-day)
- Principles (behavioral guidelines)
- Relationship to other team members

This is the agent's identity document. Every agent should have one.

**Rig culture (`CULTURE.md`)**

The rig-wide constitution. Applied to ALL agents in the rig:
- Communication norms (use `rig send`/chatroom, not raw terminal commands)
- Coordination protocol (how work flows between pods)
- Quality standards (what "done" means)
- Commit/merge policy
- Escalation rules

Think of this as the team operating manual that every team member reads on day one.

**Startup context (`startup/context.md`)**

Boot-time grounding information specific to this agent's operating environment:
- Identity recovery instructions (`rig whoami --json`)
- Environment details (service URLs, access credentials, ports)
- System check instructions (what should be running, how to verify)
- Role-specific delegation information (who to ask, who delegates to you)

This is especially important for managed-app specialists (e.g., a Vault specialist needs to know the Vault address and dev token).

**Project documentation**

Rig-level startup files that teach the agent about the project:
- Architecture overview
- Key conventions
- Domain vocabulary
- Recent context (what's been happening, what's in progress)

These go in rig-level or pod-level startup blocks and are delivered to relevant agents.

---

## The Layering Model

Startup content is merged additively through layers. Each layer adds to what the previous layers provided. Later layers do NOT replace earlier layers — they append.

### The Layers (in delivery order)

```
1. Agent layer     — from the AgentSpec's top-level startup block
2. Profile layer   — from the active profile's startup block
3. Culture layer   — OpenRig's default culture, then the RigSpec's culture_file
4. Rig layer       — from the RigSpec's top-level startup block
5. Pod layer       — from the pod's startup block
6. Member layer    — from the member's startup block in the RigSpec
7. Operator layer  — added by OpenRig: openrig-start.md and, on a fresh start, the onboarding pack
```

A member with a `starter_ref` gets that agent starter's files in front of the agent layer. Terminal seats
(`builtin:terminal`) skip the agent and profile layers.

### What Each Layer Is For

| Layer | Authored by | Purpose | Example content |
|-------|-------------|---------|-----------------|
| Agent | Agent spec author | Core identity and capabilities that travel with this agent type | Role guidance, default skills |
| Profile | Agent spec author | Profile-specific variations | Different skill sets for "default" vs "minimal" profiles |
| Culture | OpenRig, then the rig spec author | Team norms | OpenRig's `CULTURE-default.md` for every seat, then the rig's own `CULTURE.md` |
| Rig | Rig spec author | Rig-wide context for all agents | Project documentation |
| Pod | Rig spec author | Pod-specific coordination context | Pod SOP, intra-pod workflow |
| Member | Rig spec author | Individual member overrides | Member-specific instructions, cwd-specific context |
| Operator | OpenRig system | System-injected runtime content | `openrig-start.md` (optional delivery); on a fresh start, `openrig-onboarding-01.md` and `-02.md` unless `onboarding.default_pack.enabled` is false |

After the files, OpenRig sends a session-identity message (rig, pod, member, logical ID) once the seat is ready.

### Practical Guidance

**Most rigs only need three layers:** agent (role.md), culture, and the built-in operator layer. Start simple. Add pod and member layers only when agents in the same pod need different startup content.

**The rig's own culture file is high-value and often skipped.** Every seat gets OpenRig's default culture, but that says nothing about how this team communicates and coordinates. Write a `CULTURE.md`. Even a short one dramatically improves team coherence.

**Member-level startup is for exceptions, not the rule.** If every member has its own startup block, the layering model is being used as a configuration dump. Refactor shared content up to the pod or rig level.

---

## Delivery Mechanisms

### How Files Reach the Agent

| Delivery Hint | When | How | Use For |
|---------------|------|-----|---------|
| `auto` | Depends on the file | Resolved per file: a `SKILL.md` (or content starting `# SKILL`) is `skill_install`, any other `.md` is `guidance_merge`, and any other file is `send_text` | Default — let OpenRig decide |
| `guidance_merge` | Before harness boot | Merged as a managed block into `AGENTS.md` (Codex, Pi) or `CLAUDE.md` (Claude; `CLAUDE.local.md` with the rig's `managed_blocks: { claude-code: CLAUDE.local.md }`) | Role guidance, culture, project context |
| `skill_install` | Before harness boot | Copied to runtime's skill directory | Skills |
| `send_text` | After harness is ready | Sent as text to the agent's hc terminal | Boot-time grounding, identity hints, instructions to read skills |

### Delivery Timing Matters

Files delivered via `guidance_merge` and `skill_install` happen BEFORE the agent's harness boots. The agent sees them immediately when it starts — they're part of the initial context.

Files delivered via `send_text` happen AFTER the harness is ready. The agent receives them as messages in its terminal. Use this for:
- Identity grounding (agent reads and processes the instructions)
- Instructions to load skills (the files are already projected, the message tells the agent to read them)
- Context that should feel like an operator briefing, not pre-loaded content

On a fresh launch the first message is one turn: the session identity, the first `send_text` file and, when a startup
proof is selected, its challenge (below).

A file's `required` field defaults to `true`: a required file that can't be delivered fails startup, and an optional
one is dropped without a message.

### Readiness, startup proof and failure

**Readiness.** After launch OpenRig polls the pane until the harness is interactive (backing off 1, 2, 4, 8 and 16
seconds), for up to 30 seconds by default. Change the window with
`rig config set runtime.readiness_timeout_seconds <1-600>` (or `OPENRIG_RUNTIME_READINESS_TIMEOUT_SECONDS`); it
applies to the next launch. A recognized prompt (the attention codes above) ends the wait at once as
`attention_required`. A timeout ends startup as `failed` ("Readiness timeout after Ns — harness did not become
interactive"), and the post-launch files aren't sent.

**Claude submission check.** For each startup message to a Claude seat, OpenRig makes a bounded check that the prompt
was submitted. When the capture can't tell, it records the submission as unverified and carries on. When it sees the
same prompt still sitting in the input, it presses Enter once more; if it's still there, it warns "Startup prompt still
staged in <session>; press Enter in that pane." The seat can still end `ready` with its submission `unverified` or
`staged`, so `ready` doesn't prove the prompt was submitted. After all files and actions are delivered, readiness is
checked once more, so a prompt that appears by then gives `attention_required`.

**Startup proof.** A `startup_proof` action selects `authenticated` or `none` (the default is none; the last applicable
one wins, and it needs `idempotent: true`). With `authenticated`, a fresh launch of an agent seat includes a challenge,
and the seat answers it with `rig startup-proof submit --challenge-id <id> --answer <answer>`. `rig ps --nodes --full`
shows the result in the ORIENTED column: `verified`, `missing`, `rejected` or `n-a`. A missing proof doesn't block startup.

**After a failure.** Delivery, launch and action failures, and readiness timeouts, give `failed`. Every 30 seconds the
context monitor marks a `failed` or `attention_required` seat `ready` once its pane reads ready, unless fresh context
is still pending for `rig seat continue`. A seat that timed out can therefore read `ready` without having received its
post-launch files. If it needs them, first look at what that occupant has done; then
`rig seat launch <seat> --fresh --reason <text>` starts a blank conversation for the seat. If the occupant is still
live, the command refuses with `session_live` unless you also pass `--stop`, which replaces that occupant deliberately.

**Relaunch checks.** Before `--stop` stops a live occupant, the launch checks the seat's own unfinished work, and
refuses with `relaunch_check_held` (naming each holder or process; nothing is stopped) when:
- a lease is held on the seat: `rig seat lease <seat> --holder <name> --pid <pid> [--reason <text>]` registers one
  (a script that takes a shared UI test host, say, registers on acquire and runs `--release` when done). It counts
  while its process is alive: the same pid with the same start time, so a reused pid does not count. A lease whose
  process has gone is stale, ignored and named in a warning. One whose start time cannot be matched only warns;
- the seat's agent is still running processes other than MCP servers, language servers and caffeinate (a build or a
  test run left under it would be orphaned, still writing into the worktree). These are recognised by what runs, never
  by an argument. The agent is recognised per runtime: on a Pi seat, OpenRig's runner and the `pi` it
  starts are the agent.

A fresh launch of a seat with no live pane stops nothing, but it still checks the seat's leases and refuses the same way
while one is held: `rig seat launch --fresh` on a stopped seat, and the TUI's explicit fresh. The children check needs a
running agent, so there it does not apply. `rig up --existing` and `rig start` (a restore) do the same for each seat they
start fresh rather than resume, including every seat named with `--fresh`. A leased seat is not started and its row says
`relaunch_check_held`, naming the holder; every other seat starts as usual. So does `POST
/api/rigs/:rigId/nodes/:logicalId/launch` for a seat in a pod (it goes through the same restore).

A handover whose successor replaces the retiring occupant in its pane (`rig seat handover` and `rig handover` with
`--source fresh`, the default, `fork:<id>` or `rebuild`) runs both checks against the retiring occupant, with the seat's
own `relaunch_checks` settings, before anything is captured or stopped (workspaces-o9o.93). While one is held it is
refused with `relaunch_check_held` (HTTP 409), naming each holder or process, and the seat keeps its occupant.
`--despite lease` and `--despite children` hand over anyway; the result warns which held checks it went past, and the
handover records its `--reason`. `--dry-run` shows the refusal it would meet ("Would be refused: …"). A check that
cannot be read only warns. `--source discovered:<id>` rebinds a session the operator already prepared and stops
nothing, so it is not checked.

Not checked, so a held lease does not stop them:
- a seat a restore resumes (its saved conversation continues; nothing is replaced);
- a rig's first launch from its spec (`rig up <spec>`), whose seats are new;
- the kernel's boot, and the TUI's start of a kernel seat that never had an occupant;
- a handover with `--source discovered:<id>` (above);
- `POST /api/rigs/:rigId/nodes/:logicalId/launch` for a seat outside any pod, or with `retryStartupFrom`.

`--despite lease` and `--despite children` launch anyway, one check each; the launch event records them with the
`--reason`. A check that cannot be read (no pane process, an unreadable lease folder) only warns, so a broken seat can
still be recovered. `--plan` shows every check's verdict.

The seat's newest handover file (`HANDOVER*.md`, unless its spec names another) in its own folder is when its old occupant last wrote down what it knew. Without
`--hand-over-since`, when it was written during the retiring occupant's tenure and is earlier than the launch's own
start, messages the old occupant took from then on are handed to the fresh one as well, and the result names the file
(`handOver.sinceSource: handover_file`). An explicit `--hand-over-since` is used as given, earlier or later than the
file (`handOver.sinceSource: hand_over_since`); the result still names the file and when it was written
(`handOver.handoverFileWrittenAt`), and the CLI says it was not used. Either way the fresh occupant is sent its path. A file from an earlier tenure, one
whose tenure is not recorded, or a folder that cannot be read is named in a warning and not used. A seat's spec can name
its own handover file and add expected children with the member field `relaunch_checks` (see the rig-spec reference);
the defaults (`RELAUNCH_CHECK_DEFAULTS`) stay the floor.

**Where a fresh seat's startup files come from.** A fresh conversation has no continuity, so `rig seat launch --fresh`
reads the rig's spec again as it is now. OpenRig records the spec a rig was launched from in the spelling you used: a
spec library link keeps its link path, so a link that now points at a newer release gives the fresh seat that
release's role, culture and startup files. The seat's working folder, runtime, model and permissions stay as they
are. The launch is refused with `startup_source_unavailable`, and nothing is stopped, when that spec or a link on its
path no longer exists, no longer parses, the seat's agent no longer resolves, a required startup file is missing, or
the seat fails the same preflight a first launch runs (for example a culture file that is not a single-link regular
file within the size limit). It is refused with `startup_source_changed` when the spec now gives the seat a different
runtime, agent ref or profile (an agent ref spelled differently that reaches the same real persona folder, links followed,
is the same agent). A fresh launch never changes a seat's identity. For an agent ref or profile, `rig seat apply-spec`
adopts the spec's. A runtime it cannot change: the refusal prints the two routes that work, launching with
`--startup-from stored`, or copying the spec into the shared-docs rigs folder, declaring the seat there as it runs, and
recording that copy with `rig spec-source set`. `rig add` prints the same note when the rig's recorded spec declares the
added seat differently, so a cutover (`rig remove`, then `rig add` on another runtime) learns it at once. It is refused with `startup_source_untrusted` when the recorded source no longer lies in a trusted spec folder (a rig recorded by `rig up` from some other folder, or a link retargeted since): the rules `rig spec-source set` applies are checked again at every read.

The **saved startup files** are the ones the seat's last successful launch wrote: its first launch, or the last fresh
launch that started an occupant (they then hold that release's files). A launch that fails leaves them unchanged.
Pass `--startup-from stored` to replay them instead of reading the spec. A rig created before OpenRig recorded spec
sources (or not from a spec file, such as a bundle install), and a seat the spec does not declare (one added with
`rig add`), replay them too and say so in a warning; `rig up` and `rig start` print that warning when you accept a
fresh start. The result and the `seat.fresh_launched` event name the source used. A resumed seat does not read the
spec again: a resumed conversation already holds the text it was given.

`rig up <rig> --existing` re-reads the spec only for a seat you list with `--fresh <seat>`: that seat reads the
rig's spec as it is now, exactly as `rig seat launch --fresh` does, or replays its saved files when you pass
`--startup-from stored`. A listed seat whose spec can no longer start it is reported `failed` with the reason and the
per-seat command to start it from its saved files, and nothing is started for it; its siblings are restored. A seat
it resumes keeps its saved startup files, and so does every other seat it starts fresh (by restore policy, with no
history, or rebuilt from a checkpoint): it comes back on its own saved setup exactly as before, without reading the
spec, so no spec check can refuse it. The one check such a seat does meet is the lease check above: a seat started
fresh while a lease is held on it is not started (`relaunch_check_held`), and `--plan` says so in advance. A restore never writes a snapshot's older copy of the startup files over the seat's newer saved files, so restoring an
older snapshot after a fresh launch picked up a new release does not take the seat back to the old release. Each
seat a restore starts fresh names its source in the restore result (`startupSource`), in the `restore.completed`
event and under the seat in `rig up` and `rig start` output: the spec it re-read and the agent version it moved
from and to, its saved files (with why: not listed with `--fresh`, `--startup-from stored`, no recorded source),
or a snapshot's copy. A snapshot's copy is used only when the seat has no saved files of its own, or when its saved
files cannot be used: not JSON, or the wrong shape; or, for a seat not listed with `--fresh`, another runtime than the
seat's (a listed seat that would replay saved files naming another runtime, with `--startup-from stored` or on a rig
with no spec to re-read for it, is refused with `startup_context_runtime_mismatch` instead). Snapshots copy the saved files as
they are, so a snapshot taken after they broke carries the same damage: restore passes any copy it cannot use over and
replays the newest snapshot copy that is valid (normally one taken before the break), says which snapshot in its
warnings and under the seat, and the launch saves it as the seat's new files. When no snapshot holds a valid copy,
nothing is started for the seat: a plain `rig up --existing` is refused before it starts anything
(`saved_startup_context_unusable`, which `rig restore-check` predicts with the same text), and a seat listed with
`--fresh`, or a `rig launch` target, is reported `failed` ("Fresh start refused") while its siblings are restored.
A seat that resumes replays nothing, so a broken copy does not stop it.
`rig seat launch --fresh --startup-from stored` cannot use unreadable saved files, and its refusal says which way back
holds. When the rig records a spec source, `rig seat launch '<seat>@<rig>' --fresh --stop --reason "<why>"` (the
default, which re-reads the spec) heals every kind of unreadable row, leaves the other seats running, and delivers the
spec's current startup files, not the saved ones; if the spec can no longer start the seat it is refused and changes
nothing. `--startup-from snapshot:<snapshot-id>` (on `rig seat launch --fresh`, and on `rig up <rig> --existing
--fresh <seat>`) replays that snapshot's copy of the seat's startup files instead. The copy is checked before anything
is stopped or launched, by the same rule as the saved files (a valid startup setup for the seat's runtime); a snapshot
of another rig, one that does not hold the seat, or a copy that cannot be used is refused, and the refusal names the
newest snapshot whose copy can be used. When the saved files cannot be read and some snapshot holds a valid copy, the
refusal of `rig seat launch --fresh --startup-from stored` names that command for the newest one: it heals only this
seat and leaves the others running. Otherwise restore is the way back: `rig down <rig>`, then
`rig up <rig> --existing --fresh <seat> --startup-from stored` (this restarts every seat). An automatic snapshot
(`rig down`, the periodic snapshot, an auto-rehydrate capture) no longer fails because one seat's saved files are not
JSON: that seat gets no copy, the rest of the rig is captured, and the capture warns (`rig down` lists it under its
warnings and exits 2). If no snapshot holds a valid copy, the saved row has to be repaired outside restore.

**Preview before replacing a seat.** `rig seat launch <seat> --fresh --plan` inspects the selected
seat without starting a terminal, stopping or launching a process, projecting startup files, or changing
lifecycle/queue records. Add `--json` for structured output. `--fresh` is still required;
`--reason` is optional for the preview and required when executing. Pass `--stop` to preview the
intended replacement of a live managed occupant. Adopted and unmanaged occupants remain blocked.

The plan identifies the target, current occupant, stop requirements, blockers, startup source and counts,
and each sibling seat's unchanged effect. Siblings stay attached and untouched. Launch composes
a new command through the runtime adapter using current settings; it does not replay a stored
wrapper command. The seat's launch environment and managed executable selection still apply.
The plan does not construct or display the launch command.

A preview is a snapshot, not a reservation or a native-readiness check. An unreadable seat host (the hc core) produces
`complete: false` and `launchable: null` (unknown), unless a known blocker already proves
`launchable: false`. A successful preview exits 0, including blocked or incomplete plans; scripts
must inspect `launchable === true` before deciding to execute. Request failures still exit nonzero.
Execution always resolves and checks the current state again. An older daemon without the preview
endpoint refuses the request; the CLI never falls back to executing a launch.

### The `applies_on` Field

Each startup file and action specifies when it applies:
- `fresh_start` — delivered when a new conversation starts: the first launch, `rig seat launch --fresh`,
  `rig seat continue`, and seats restored with `--fresh`
- `restore` — delivered when a seat is restored, including a restore whose resume falls back to a fresh conversation
- Default: `[fresh_start, restore]` (both)

Use this to avoid re-sending context that the agent already has from its resumed conversation. For example, a one-time project briefing might only apply on `fresh_start`, while identity grounding should apply on both.

---

## Deterministic Configuration

The AgentSpec and RigSpec allow declaring deterministic environment configuration:

### What the Spec Supports

**Hooks** ship inside plugins: declare the plugin under `resources.plugins[]`. AgentSpec validation refuses
`resources.hooks`.

**Runtime resources** (in `resources.runtime_resources`):
```yaml
resources:
  runtime_resources:
    - id: claude-settings
      path: runtime/claude-settings.fragment.json
      runtime: claude-code
      type: claude_settings_fragment
```
Runtime-specific configuration files projected into the agent's runtime environment.

**Startup actions** (in `startup.actions`):
```yaml
startup:
  actions:
    - type: send_text
      value: "/install-mcp my-server"
      phase: after_ready
      idempotent: true
```
Each value is typed into the harness's input and submitted, so it is a prompt or a slash command, not a shell command.
Types are `send_text`, `slash_command` and `startup_proof` (see "Startup proof" above); `shell` is refused.
`idempotent` is required, and an action that isn't idempotent must not list `restore` in `applies_on`. Both phases
run after the harness is ready: `after_files` (the default) after the post-launch files, then `after_ready`.

### Current Support Matrix

| Capability | Status | Notes |
|------------|--------|-------|
| Guidance file projection (`guidance_merge`) | **Supported** | Reliable. Primary delivery mechanism. |
| Skill projection (`skill_install`) | **Supported** | Reliable. Skills are copied to workspace. |
| `send_text` delivery after ready | **Supported** | Reliable. Requires harness to be ready. |
| Hooks | **Through plugins** | Declare a plugin under `resources.plugins[]`; `resources.hooks` is refused. |
| Runtime resource projection | **Supported for recognized fragments** | `claude_settings_fragment`, `claude_mcp_fragment`, and `codex_config_fragment` are applied to provider config. Unknown types are copied to runtime extension directories. |
| Permission configuration | **Native settings plus managed launch flags** | OpenRig launches Claude with `acceptEdits` and Codex with `workspace-write` unless an explicit supported selection changes them; a seat with no policy, selection or named Codex profile also gets the per-launch [team default](rig-spec.md#team-launch-defaults), and the `kernel` rig's seats get a wider operational default ([rig spec, "At launch"](rig-spec.md)). Neither is written to a settings file. Use [the first-user permission guide](getting-started.md#opt-in-permissive-operation) for opt-in and custom choices. |
| MCP installation | **Supported for Claude fragments** | A selected `claude_mcp_fragment` is merged into the project's `.mcp.json`. Claude asks to approve new servers found there; that prompt stops startup as `mcp_gate` until someone answers it and runs `rig seat continue`. Otherwise use `/mcp` or `claude mcp add`, or describe the servers in startup files for the agent to configure. |
| System dependency installation | **Not deterministic** | Describe in startup files; agent handles via shell commands. |
| Recurring tasks / wake timers | **Runtime-dependent** | Claude Code supports recurring tasks via the `/loop` command. Codex does not have a confirmed equivalent. Orchestrators should include `/loop` instructions in startup for Claude Code agents. |

### The Approach: Describe, Then Let the Agent Handle It

For anything beyond `guidance_merge`, `skill_install`, and `send_text`, the recommended approach is:

1. **Describe the desired end state** in a startup file (e.g., "You need these MCP servers configured, these permissions set, these hooks installed")
2. **Include a system check** in the startup instructions ("Verify your environment: check that X is installed, Y is configured, Z is accessible")
3. **Empower the agent to self-configure** ("If any of these are missing, install/configure them")
4. **Optionally also declare it in the spec** for when deterministic support improves — the spec serves as the blueprint, and the startup file serves as the fallback instruction

This way, when deterministic support becomes fully reliable, the agent will boot up, see that everything is already set up (by the deterministic path), run its system check, confirm everything looks good, and proceed. Until then, the agent reads the instructions and handles the setup itself.

### Runtime Config Disclosure

OpenRig performs best-effort deterministic runtime configuration for managed sessions. Core bootstrap stays minimal; user/custom policy belongs in spec-selected runtime resources. These writes are intentionally invasive and should be disclosed plainly:

- Claude global config: `~/.claude/settings.json`
  OpenRig no longer writes a core `Bash(rig:*)` permission allowance here. Older
  installations may retain one; existing user settings are not removed.
- Claude global state: `~/.claude.json`
  Purpose: pre-trust managed workspaces and mark onboarding complete for fresh managed sessions.
  Explicit permission modes use the launch-selected `HOME/.claude.json`, or
  `<CLAUDE_CONFIG_DIR>/.claude.json` when that variable is set. Classic startup
  retains the daemon-home path.
- Claude project-local config: `.claude/settings.local.json`
  Purpose: apply context collector/activity hooks and selected `claude_settings_fragment` resources inside the project without committing them to git.
- Claude project-local MCP config: `.mcp.json`
  Purpose: apply selected `claude_mcp_fragment` resources for Claude in that project.
- Codex global config: `$CODEX_HOME/config.toml`, or `~/.codex/config.toml` when unset
  Purpose: pre-trust managed workspaces and apply selected `codex_config_fragment` resources. Codex currently has no equivalent project-local MCP config path for global profile settings.
- Global skill folders: `~/.claude/skills` and `~/.agents/skills`
  Purpose: daemon startup seeds the `openrig-skills` and `refocusing` skills and the person-facing `rigs` skill. Each
  upgrade refreshes the `rigs` skill; a copy installed another way is left as it is.

Two important caveats:
- these writes are best-effort and should still be paired with startup guidance so the local agent can verify and repair them if needed
- already-running seats may need restart before they pick up newly written config

Permission mode and runtime resource projection are separate. A selected fragment
can affect native configuration, but OpenRig's launch flags can override those
values. Recording a config-surface `permission_policy` is not proof that its
rules were translated or applied. See [permission precedence and limits](getting-started.md#custom-settings-and-precedence).

### Separate Codex homes for separate installations

Set an **absolute `CODEX_HOME` in the environment that starts the daemon** when
you want a separate Codex configuration and state root. OpenRig uses that root
for its startup hook setup/removal and trust records, feature flag, workspace
trust and selected config fragments. Startup can write those files even when
the daemon has no seats.

The explicit selection also applies to future managed Codex fresh, resume and
fork launches, their capability/profile/configuration probes, native thread and
context reads, and plugin-cache discovery. Launch commands reassert it after
pane shell startup, so an rc file cannot silently switch that launch to another
Codex home. Executable and PATH selection stay the same. Existing running
sessions are not moved or restarted; a thread in another home is not searched
as a fallback for an explicitly selected home.

**With `CODEX_HOME` unset, a second install still shares `~/.codex`.** Setting only
`OPENRIG_HOME` separates OpenRig state, not provider configuration. The default
launch behavior is unchanged, including existing pane-shell overrides.

OpenRig does not copy or migrate authentication, history, rules, trust or
settings into the selected home. A separate file-backed home needs its intended
authentication provisioned if absent; OS credential stores and other config
layers can behave differently, so a new login is not universally required.
Explicit Codex auth commands resolve their **caller's** `CODEX_HOME`, otherwise
`$HOME/.codex`; contacting a daemon with `OPENRIG_URL` does not retarget auth
save/switch/registry writes to that daemon's selection. Set the intended root
on those commands as well.

This separates provider files, not OS users or accounts. Project-local resources
still use the selected project directory; shared project and system settings
remain shared.

### Runtime Differences

**Every runtime: the seat PATH.** A seat's tool commands run with two OpenRig directories first on `PATH`, ahead of
everything your shell startup files add: `$OPENRIG_HOME/run/seat-bin/<id>`, which holds only this install's `rig`, and
`$OPENRIG_HOME/rig-bin`, which holds the `git` shim that places `git worktree add` under `<repo>/.rig-worktrees`. OpenRig
adds them after the pane's shell has read its rc files, so a Homebrew or linuxbrew `git` earlier on your `PATH` does not
bypass the shim. If OpenRig cannot build this prefix, the seat still launches, and the daemon log names the reason after its UTC timestamp prefix:
`[seat launch] Environment correction unavailable for <seat> (<reason>)`.

**Claude Code:**
- Reads from `CLAUDE.md` and `.claude/` directory
- Recurring tasks via the `/loop` command (e.g., `/loop 5m "check rig health"`) — this is NOT hooks; hooks are event-driven
- MCP server management via `/mcp` interactive command or `claude mcp add` from CLI
- Event-driven hooks system in `.claude/settings.json` — reacts to events like `PreToolUse`, `PostToolUse`, `SessionStart`, etc. (not time-based)
- Permission allowlisting via `.claude/settings.json` (`permissions.allow`, `permissions.deny`, `permissions.defaultMode`)
- Can self-configure MCP servers, permissions, and hooks from startup instructions

**Codex:**
- Reads from `AGENTS.md` and `.agents/` directory
- Recurring task support is limited — no confirmed equivalent of Claude Code's `/loop` command
- MCP configuration mechanism differs from Claude Code
- Approval policy and sandbox access are separate controls. OpenRig's default
  `-s workspace-write` selects the sandbox; it does not force `-a`. A member's
  `codex_config_profile` selects native `-p`, distinct from the AgentSpec `profile`.
- On that plain `-s workspace-write` launch (fresh, resume, fork or restore), a
  short-lived `codex app-server` first reads Codex's own configuration with the
  seat's executable, home and working directory. OpenRig adds
  `-c sandbox_workspace_write.network_access=true` only when no configuration
  layer sets network access and no managed requirement could restrict it. A
  timeout, error or unrecognized answer adds nothing. Named profiles and full
  bypass are not read. The read may write Codex's own state files in
  `CODEX_HOME`, read its login and fetch managed policy, as a Codex start does.
- Managed launches pass `-c check_for_update_on_startup=false`, so Codex skips its startup update check; your Codex
  config is not changed.
- Managed launches also pass `-c allow_login_shell=false`, so Codex runs each tool command in a non-login shell that
  keeps the seat's PATH. A login shell re-runs your login profile (on macOS, `path_helper` and `brew shellenv`), which
  reorders PATH and would put your own `git` ahead of OpenRig's worktree shim. Commands that rely on something only a
  login profile sets need it in your interactive shell setup instead; your Codex config is not changed.
- Can self-install dependencies from instructions but timer/recurring behavior is not reliably available

**Pi:**
- Read `AGENTS.md` in the working directory; guidance is merged there, added to Pi's own system prompt
- Selected skills are projected into the seat's own agent directory under OpenRig's state, not into a shared
  workspace folder

**Terminal seats** (`builtin:terminal`) get no agent or profile layers and no startup proof.

When authoring startup content, note which instructions are runtime-specific. For example, an orchestrator that needs a monitoring loop should include instructions like: "If running Claude Code, use `/loop 3m` to periodically check rig health. If running Codex, check rig health at the start of each task cycle instead."

---

## Patterns and Anti-Patterns

### Good Patterns

**Start with role + culture + one skill**
```
agent.yaml → guidance/role.md
rig.yaml → culture_file: CULTURE.md
profile → uses.skills: [openrig-user]
```
This is the minimum effective startup. The agent knows who it is, how the team works, and how to use the rig.

For seats sharing a working directory, keep each role in its own AgentSpec startup entry:

```yaml
startup:
  files:
    - path: guidance/role.md
      orientation: role
      delivery_hint: send_text
      required: true
```

`rig queue whoami --json` reports only the calling seat's explicitly marked role
bindings, independently of its current work. The `role.state` is `no-record`,
`not-declared`, `missing`, `present`, or `unknown` when identity, storage or the
observation is unavailable. Files retain their original `path`, `absolutePath`
and `ownerRoot` plus the currently resolved `resolvedPath` and
`resolvedOwnerRoot`. Built-in packaged paths follow the running installation;
existing development-checkout paths stay where they were recorded.

`recordedAt` is the startup-context record write/attempt, which happens before
launch succeeds. Exact resume can retain an older record. `present` means the
resolved file currently exists, not that its bytes still match the spec or that
the agent read it. Unmarked startup files and startup actions are not exposed.

Refocus includes the role path and a re-read reminder with topology or both trees,
even if the trace fails. Work-only mode omits it; disabling refocus still disables
the entire hook. Custom refocus prose keeps its existing precedence. The hook
reuses its work lookup, or makes one bounded lookup when the work node is explicit;
a failed or skipped lookup reports `unknown`.

The shipped kernel seats no longer project their role into shared guidance.
Existing user files and legacy role blocks are left intact; this is not a cleanup
of already-installed shared blocks. General user-authored guidance projection is
unchanged.

**Separate project context from role**

Don't put project documentation inside the role guidance. The role is about the agent's function; project context is about what the agent is working on. Use rig-level or pod-level startup files for project context.

**Tell the agent about its skills explicitly**

In a startup file or guidance, include a line like:
```
You have the following skills loaded: openrig-user, test-driven-development, systematic-debugging. Use them.
```
This prompts the agent to actually invoke the skills, not just have them as passive context.

**Include a system check in startup context**

```
## System Check

After identity recovery, verify:
1. `rig ps --nodes` shows your rig running (scoped to your session's rig by default; outside a managed session name it explicitly: `rig ps --nodes --rig <name>`)
2. `rig env status <rig>` shows services healthy (if applicable)
3. Your working directory is correct
4. Required tools are available (node, npm, git, etc.)

If anything is missing, fix it before starting work.
```

### Anti-Patterns

**Dumping everything into one giant CLAUDE.md**

Don't. Use the layering model. Role goes in the agent spec. Culture goes in the rig spec. Project context goes in rig/pod startup files. If everything is in one file, you can't reuse any of it.

**Duplicating skill content in guidance files**

If you find yourself copying text from a skill into a guidance file, stop. Reference the skill instead. Skills are projected; guidance should point to them, not duplicate them.

**Using send_text for content that should be pre-loaded**

If the agent needs to know something BEFORE it starts reasoning, use `guidance_merge` (delivered before boot), not `send_text` (delivered after boot). `send_text` is for instructions the agent should process as a first task, not for foundational context.

**Over-specifying member-level startup**

If every member has a large startup block, the rig spec becomes a configuration dump. Refactor shared content up to the pod level. Member-level startup should be small overrides, not complete agent briefings.

**Relying on deterministic hooks for critical setup**

If your rig REQUIRES a hook to function and the hook installation fails silently, the agent won't know something is wrong. Always pair deterministic config with a startup instruction or system check that verifies the result.

---

## Authoring Checklist

When creating a new agent's startup experience:

- [ ] Write a `guidance/role.md` — who is this agent?
- [ ] Reference it in `startup.files` with `orientation: role` and `delivery_hint: send_text`. Avoid projecting distinct seat roles into one shared `AGENTS.md` or `CLAUDE.md`.
- [ ] Write a rig `CULTURE.md` if the rig doesn't have one
- [ ] Choose skills from the shared pool via profile `uses`
- [ ] Write a `startup/context.md` if the agent needs environment grounding
- [ ] Include a system check in the startup context
- [ ] Verify the agent spec validates: `rig agent validate agent.yaml`
- [ ] Verify the rig spec validates: `rig spec validate rig.yaml`
- [ ] Run the advisory authoring check: `rig spec audit rig.yaml`
- [ ] Test by launching the rig and checking that the agent received the expected content
