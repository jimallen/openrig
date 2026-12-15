---
kind: as-built
title: Antigravity (agy) Seats — Per-Seat HOME, Conversation Copy-In, Explicit Skills
status: active
topics: [agent-runtime, runtime-control]
domains: [engineering-advisor, operating-advisor]
applies-when: |
  Need to know where an agy seat keeps its login, conversations and skills, what
  environment an agy seat launches with, how a resumed conversation reaches the
  seat, which skills an agy seat sees, or on which platforms the per-seat HOME
  is active.
siblings: [adapters-and-runtimes.md, agent-spec-and-startup.md]
prerequisite-reads: [../README.md, adapters-and-runtimes.md]
last-verified-against-source: 36cfc9ca38335036a56d76d74f5a7a02f8b5d0aa
last-updated: 2026-12-08
---

# Antigravity (agy) Seats — Per-Seat HOME

Source snapshot: `36cfc9ca38335036a56d76d74f5a7a02f8b5d0aa` (workspaces-dlno.7, on dlno.5, on release-7 90f88b282). Paths and line numbers below are as of
that commit. Runtime observations are labelled as such, with the agy version they were made on.

An agy seat does not run in the operator's HOME. On Linux the daemon gives every agy seat its own HOME inside the
instance's state folder. The seat then reads no operator `~/.gemini/*` file, and it keeps its own conversations. A
conversation the seat resumes is copied in once from the operator's folder. A skill reaches the seat only when the
rig or the operator names its source. This page describes that layout, the environment a seat launches with, and
where the design stops.

## 1. Where it applies

- **Linux only.** `isAgyPerSeatHomeSupported` (`domain/provider/agy/agy-seat-home.ts:48`) is true for `linux`
  alone. On darwin, bash/zsh and Keychain behaviour under a moved HOME are unverified, so a darwin seat keeps
  the operator HOME and the fail-closed ambient fence below.
- **On by default.** The per-seat HOME is on wherever it is supported (since workspaces-dlno.5). It is active
  when enabled, the platform is supported and the daemon HOME is an absolute path
  (`isAgyPerSeatHomeActive`, `agy-seat-home.ts:61`). Passing `perSeatHome: false` to the adapter turns it off;
  `startup.ts` passes none, so the default holds.
- **Never both off.** While the per-seat HOME is inactive, the ambient isolation fence stays on: launch and
  resume refuse an operator `hooks.json` in `~/.gemini/config/`, `~/.gemini/` or `~/.gemini/antigravity-cli/`;
  permission rules in `config.json` and `antigravity-cli/settings.json`; `global_workflows/`; and an MCP config
  that is not allowed for the seat (`checkAgyAmbientIsolationFences`, `adapters/agy-protocol.ts:1687`). The fence
  lifts only when the per-seat HOME is active, because that seat never reads the operator files.

## 2. Layout

The state root is `<OPENRIG_HOME>/state/agy` (`startup.ts:1119`); `agySeatPaths` (`agy-protocol.ts:114`) places a seat under it:

```
<OPENRIG_HOME>/state/agy/<session>/          seatDir: never passed to agy
├── home/                                    the seat's HOME (0700); never passed to --add-dir or trusted
│   ├── .gemini/antigravity-cli/
│   │   ├── jetski_state.pbtxt               seeded from the daemon HOME (login account scope)
│   │   ├── installation_id                  seeded from the daemon HOME
│   │   ├── cache/onboarding.json            written by the daemon: suppresses first-run onboarding
│   │   ├── conversations/<cid>.db|.pb       the seat's conversations
│   │   └── brain/<cid>/                     per-conversation memory and transcript logs
│   ├── .gemini/antigravity-unified-session  seeded from the daemon HOME: agy 1.5.30+'s signed-in marker (0 bytes)
│   └── .config/antigravity/credential-user-scope   seeded from the daemon HOME when it exists
├── workspace/                               the only state folder passed to --add-dir and trusted
│   ├── AGENTS.md                            projected guidance
│   └── .agents/skills/<name>/SKILL.md       explicitly projected skills (section 5)
└── daemon/                                  daemon-private, never passed to agy
    ├── restore-child-home.sh                BASH_ENV script (0600)
    ├── settings.json, status.json, launch.json, agy.log
```

- **Seeds.** `prepareAgyPerSeatHome` (`agy-protocol.ts:1485`) copies the four seed files listed in
  `AGY_AUTH_SEED_REL_PATHS` (`agy-seat-home.ts:28`) at 0600. It refreshes a seed when the source changes or when
  the copy's mode was loosened, and refuses a symlinked or non-regular source or target. A seed whose source does not exist is skipped: agy 1.5.30/1.5.31's
  login writes no `credential-user-scope`, and without the signed-in marker `.gemini/antigravity-unified-session` a seat
  launches to agy's login screen (workspaces-dlno.7; measured 2026-12-15 with `agy login --status`). The onboarding file goes
  at `AGY_PER_SEAT_HOME_ONBOARDING_REL` (`agy-seat-home.ts:12`), never at `.gemini/config/config.json`.
- **Confinement.** Every folder the daemon creates under the state root goes through `ensureConfinedDir`
  (`agy-protocol.ts:144`): it must be strictly inside the state root, with no symlinked ancestor, and is created 0700.
- **Login token.** The seeds name the account but are not the token. On agy 1.5.26, agy loads its stored
  token from the session-bus keyring first and falls back to a file. Measured 2026-12-08 in a private HOME with
  the session bus unreachable: the log read "Failed to load stored token from keyring, falling back to file", and
  agy refused with "authentication required". A seat launched by the daemon inherits the daemon's session bus,
  so it signs in with the operator's keyring login. Measured 2026-12-15 on agy 1.5.31 (dlno.6 real run, a private instance
  with its own session bus and keyring): seats with the four seeds signed in from the shared keyring, ran tools, and resumed
  a copied-in conversation.

## 3. Launch environment (Option 1A)

`buildAgyPerSeatHomeEnv` (`agy-seat-home.ts:252`) returns the block that launch and resume put in front of `agy`:

| Variable | Value | Why |
|---|---|---|
| `HOME` | `<seatDir>/home` | the seat's own login seeds and conversations |
| `XDG_CONFIG_HOME` | `<seatDir>/home/.config` | `credential-user-scope` lives here |
| `XDG_CACHE_HOME`, `XDG_STATE_HOME`, `XDG_DATA_HOME` | the daemon HOME's `.cache`, `.local/state`, `.local/share` | shared tool caches; agy writes none there (dlno P1) |
| `HEAVY_RUN_DIR` | `<daemon HOME>/.local/state/heavy-run` | one load queue for every seat |
| `GIT_CONFIG_GLOBAL` | `<daemon HOME>/.gitconfig`, when it exists | the operator's git identity |
| `BASH_ENV` | `<seatDir>/daemon/restore-child-home.sh` | see below |

`buildAgyCommand` (`agy-protocol.ts:1940`) runs `env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY <block> agy
--settings … --add-dir <workspace> --log-file …`. Unsetting `SSH_*` keeps agy on Linux from skipping its silent
keyring sign-in when the daemon was started over SSH (`:1698`).

**`BASH_ENV` restores the operator HOME for commands the agent runs.** `renderChildHomeRestoreScript`
(`agy-seat-home.ts:225`) writes a script that first runs `unset BASH_ENV`, so nested shells and test runners never
inherit it. It then sets `HOME` back to the daemon HOME only when `HOME` still equals the seat home, which leaves a
test's own `HOME=/tmp/...` alone. It does the same for `XDG_CONFIG_HOME`, restoring the daemon's value or unsetting
it. Every value in the script is shell-quoted. A `run_command` inside the seat therefore sees the operator HOME, a
working `git config` and the shared `HEAVY_RUN_DIR`, while agy itself keeps the seat HOME.

## 4. Conversations: lazy per-conversation copy-in (Option 2A)

A seat starts with no conversations. When a resume names a conversation id, `copyAgyConversationIntoSeatHome`
(`agy-protocol.ts:1560`) copies that one conversation in from the daemon HOME's `.gemini/antigravity-cli/`. The
manifest comes from `agyConversationMigrationEntries` (`agy-seat-home.ts:316`):

- **The id must be a full canonical UUID** before any path is built; `.`, a short prefix or any other token is refused.
- **What is copied:** `conversations/<cid>.db`, `-wal`, `-shm` and `.pb`; `brain/<cid>/` recursively; and in
  `annotations/` and `implicit/` only entries named exactly `<cid>` or `<cid>.<ext>`, never a sibling sharing the
  prefix. Files are copied at 0600 and folders created at 0700. Any symlink, FIFO or device in a source or target
  path is refused.
- **What is never copied:** `conversation_summaries.db` with its `-wal`/`-shm`, `history.jsonl` and
  `jetbox_summaries_proto.pb` (`AGY_FORBIDDEN_SHARED_CONVERSATION_FILES`, `agy-seat-home.ts:37`). They are shared
  across every conversation, so a copy would leak other seats' conversations and share a SQLite WAL between
  processes.
- **Once only, never over the seat's copy.** If the seat already holds `conversations/<cid>.db` or
  `conversations/<cid>.pb`, nothing is copied (`agy-protocol.ts:1579`). The source is read only.

Resume prepares the seat HOME and then copies in (`agy-resume.ts:127`, `:121`); a launch that carries a resume
token does the same (`agy-runtime-adapter.ts:383`, `:386`).

**Transcripts.** `readTranscriptPath` (`agy-runtime-adapter.ts:162`) returns the `transcriptPath` the seat's status
hook last wrote to `daemon/status.json`, whatever folder it names. It does not build the path itself, so it needs no
change for the per-seat HOME.

## 5. Skills: explicit projection only (Option 3B)

A seat sees no operator skill from `~/.gemini/config/skills/`: its HOME is elsewhere, and the daemon never writes
`<seatHome>/.gemini/config/skills/`. `projectAgyExplicitSkills` (`agy-protocol.ts:1419`) copies validated
`<name>/SKILL.md` folders into `<seatDir>/workspace/.agents/skills/`, from two sources:

- the rig's `skill_sources`, resolved from the rig's recorded spec at preflight, launch and resume
  (`agySkillSourceLookup`, `adapters/agy-skill-source-lookup.ts:33`). They are bounded by the trusted spec roots,
  and absolute paths are refused;
- `OPENRIG_AGY_SKILL_SOURCES`, a delimiter-separated list of roots read at startup (`startup.ts:1122`, parsed by
  `parseAgySkillSourceDirs`, `agy-seat-home.ts:179`), for operator overrides and tests.

Projection is bounded: at most 2,000 files, 16 MiB in total, 1 MiB per file and 12 levels deep
(`AGY_EXPLICIT_SKILLS_MAX_FILES` and siblings, `agy-seat-home.ts:92`). A symlink that escapes its source root and a
hard-linked file (nlink > 1) are refused; each file is checked again on an `O_NOFOLLOW` descriptor when it is copied,
and the projected copy holds regular files only, at 0600.

## 6. Retention and privacy of seat state

- **The file routes refuse the whole agy state root.** `AGY_STATE_FOLDER` (`domain/instance-credential-paths.ts:46`) is
  in the instance's protected folders, so under an allowlist root over the instance home, every seed, conversation and
  brain transcript of every agy seat is refused for both read and write.
- **Routine paths keep seat conversations.** Inside the seat HOME, a relaunch rewrites only the seeds and the
  onboarding file; its other writes go to `workspace/` and `daemon/`. A resume never overwrites a conversation the seat already holds. The adapter's only other
  deletions are an empty projected `AGENTS.md` in the working folder and stale lean-seat manifests in
  `workspace/.agents/`, both outside the seat HOME.
- **Nothing reclaims agy seat state.** `scripts/disk-retention.mjs` prunes dead seats' `codex-seats/` and `state/pi/`
  folders but does not scan `state/agy/`. OpenRig never runs agy's own `agy conversations clean`. A removed seat's folder
  stays until `rig destroy` removes the state root, so disk use grows with every seat.
- **The operator's agy folders are not on the user-login list.** `userLoginPaths` (`domain/user-login-paths.ts:120`)
  protects the Codex and Claude logins and conversation folders under an allowlist root over the user's HOME, but has
  no entry for `~/.gemini/antigravity-cli/` or `~/.config/antigravity/`.

## See also

- [adapters-and-runtimes.md](adapters-and-runtimes.md): the runtime-adapter contract the agy adapter implements.
- [agent-spec-and-startup.md](agent-spec-and-startup.md): how guidance and skills are resolved before projection.
