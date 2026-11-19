# local/ — Jim's personal OpenRig setup (NOT for upstream)

This directory is personal, machine-specific tooling layered on top of a
stock global npm install of `@openrig/cli`. It lives on the fork only — it is not
part of any upstream PR.

## `architecture/` — fork-only architecture rules

`architecture/hexagonal-boundary.md` is the daemon's hexagonal boundary (the domain imports no adapter, no `src/db`
and no infrastructure module), with `architecture/hexagonal-baseline.txt`, the ratchet that
`packages/daemon/test/fork-hexagonal-boundary.test.ts` checks, and how `sync` records the violations in code ported from upstream (OF-223).

## `jims-team/` — custom rig spec

Role-based delivery team (7 seats) built from the personas in
`~/.claude/agents/` (chief-of-staff, architect, engineer, qa-engineer,
security-engineer, ux-engineer, devops). Build pod on Claude Code, independent
verify pod on Codex. `permission_policy: builtin:yolo` (seats boot at
`--dangerously-skip-permissions` / `-s danger-full-access`).

Install/refresh into the user spec library:

```bash
rig specs remove jims-team && rm -rf ~/.openrig/specs/jims-team
rig specs add <this-repo>/local/jims-team
```

Launch (note: user_file specs do NOT get the builtin cwd convenience default):

```bash
rig up ~/.openrig/specs/jims-team/rig.yaml --cwd "$PWD"   # from the target repo
```

## `bin/` — personal launchers (install to `~/.local/bin/`)

| Script | What it does |
|---|---|
| `rig` | PATH shim: runs the real CLI (and thus its daemon child) under Homebrew `node@22` — required while the published package pins better-sqlite3 11.x (no Node 26 prebuilds); drops out once the v13 N-API bump ships |
| `rig-claude` | `claude` with `CLAUDE_CONFIG_DIR=~/.rig/claude` (personas + skills as subagents; state separate from `~/.claude`) |
| `rig-codex` | `codex` with `CODEX_HOME=~/.rig/codex` (auth.json symlinked from personal; everything else isolated) |
| `rig-herdr` | Tile a rig's seats in herdr via the socket protocol directly, with a weighted layout (lead seat 50% width full-height, rest gridded right) and a repo-named tab — openrig's adapter only does the equal auto-grid |
| `rig-here` | Open tiles for whichever rig runs in the current directory (`--rig <name>` disambiguates); when no rig lives there it launches a per-directory `jims-team-<dirname>` instance from the library spec and tiles it |
| `claude` | Selective shim: jims-team's CoS seat (`--name exec-cos@jims-team*`) boots via `ollama launch claude --model $JIMS_COS_MODEL` (default `kimi-k3:cloud`); everything else passes through to the real binary. NB: Claude Code's `--name` flag hangs the ollama path — the shim strips it; seat identity lives in the tmux session name anyway |

## Ops notes

- **CoS vision support depends on $JIMS_COS_MODEL — `glm-5.3:cloud` rejected image input (HTTP 400, session-poisoning); verify the current model before pasting images with HTTP 400, and a pasted image poisons the session — every later turn replays it and fails). Route screenshots/UI evidence to the claude seats (or codex seats) instead. Recovery recipe after a poisoned CoS turn: `/exit` in the pane → `ollama launch claude --model "$JIMS_COS_MODEL" -- --dangerously-skip-permissions` → paste `~/.openrig/specs/jims-team/agents/chief-of-staff/guidance/role.md` (tmux load-buffer/paste-buffer) → submit → `rig reconcile-session exec-cos@jims-team`.
- **Codex seats bind profile `rig-yolo`** (`codex_config_profile: rig-yolo` on the three verify-pod members; daemon passes `-p rig-yolo` on launch/resume/handover). Profile lives at `~/.codex/rig-yolo.config.toml` (codex 0.156 requires split-file profiles; legacy `[profiles.*]` in config.toml is rejected at preflight): `approval_policy = "never"` + `sandbox_mode = "danger-full-access"`. Personal interactive codex (no profile) is back to default ask/sandbox behavior. Verified: preflight profile-load probe clean; scratch `codex exec --profile rig-yolo` → PROFILE-OK, no prompt.
