---
name: developing-openrig
description: "Use when changing OpenRig's own source in a clone of the openrig repository: finding which package or file owns a behaviour, choosing which tests to run, testing a change without disturbing the OpenRig daemon your own session runs on, judging whether a diff touches a high-risk area, or preparing a pull request. Not for operating rigs (openrig-skills) or designing rig topologies."
---

# Developing OpenRig

This skill is a map to the other maps. Each one is incomplete and may be stale: where a map and the code disagree, the
code is right, and fixing the map is a welcome contribution.

## First: which OpenRig are you in?

If you are an agent running inside OpenRig, two different OpenRigs are in play:

- **The installed one runs your session.** `rig --version` and `rig daemon status` describe it.
- **The checkout is what you're changing.** `git rev-parse HEAD` describes it.

Restarting the installed daemon does not run your checkout, and stopping it stops the agents running on it, including
you. Test your change with the repo's own harnesses, which start a private daemon and tmux server (see "Test it" below),
not by restarting the daemon you live in.

A daemon you start by hand for a probe or a survey runs in a private `OPENRIG_HOME` with `OPENRIG_TEST_LISTENER=loopback`,
which gives it one loopback listener and no other (the daemon refuses it in the default home `~/.openrig`, and beside
`OPENRIG_BIND_HOST`). `OPENRIG_BIND_HOST=127.0.0.1` is not the way: an explicit bind must be a tailnet address of the host, so
`rig daemon start` exits 1 with `daemon_listener: The daemon listens only on this host's tailnet address, and 127.0.0.1 is not one`
(measured 2026-12-09, 0.6.10 f389fe2f; workspaces-6yqe). Left to its default a daemon listens only on the host's tailnet address,
where every tailnet peer is trusted with no token (workspaces-06u5). Also set a private `TMUX_TMPDIR`: the daemon runs tmux
with no socket flag, so without it a private daemon's seats land on your own default tmux server. Working form (short root, for
the unix-socket path limit; `rig` must be the real binary, not a seat wrapper):

    R=$(mktemp -d /tmp/pi-XXXXXX); mkdir -p $R/home $R/xdg $R/tmux $R/oh; chmod 700 $R/xdg
    env -i HOME=$R/home XDG_RUNTIME_DIR=$R/xdg TMUX_TMPDIR=$R/tmux OPENRIG_HOME=$R/oh OPENRIG_TEST_LISTENER=loopback \
      PATH=<dir of the real rig>:/usr/bin:/bin rig daemon start --no-kernel --port 17491     # prints "Daemon started on port 17491 (pid N)"

`/healthz` then answers on `127.0.0.1:17491` and `ss -ltn` shows that one listener. Any tmux you start for it is
private too: `env -i` with a private HOME, `tmux -f /dev/null -S <its own socket>`, and exact targets (`-t '=name:'`).

## Find your way

| You want to know | Read | How much to trust it |
|---|---|---|
| What OpenRig can already do, before you decide something is missing | `rig context get onboarding-width/public-what-you-can-do.md`; in this checkout, `packages/daemon/context-packs-src/onboarding-width/public-what-you-can-do.md` (the installed copy can differ) | The capability map; check it before proposing a new command or calling a gap a defect |
| Whether a `rig` command already exists | `rig --help`: the full command list, before you decide a command is missing | The running binary; read the whole list, not only the command you expected |
| Whether a problem is already known | The "Known problems to compare against" section of [`docs/reference/help.md`](../../../docs/reference/help.md) | Lists known issues by symptom; check an issue's current status before relying on it |
| Whether a feature is already planned | [`ROADMAP.md`](../../../ROADMAP.md) | Check it before proposing a feature |
| How the packages fit, the request path, where to add a command, route, migration, adapter, skill, context pack or scenario | [`ARCHITECTURE.md`](../../../ARCHITECTURE.md) | Checked against the commit it names; counts come with the command to refresh them |
| Whether your change touches a high-risk area, what depends on it, what broke there before | [`docs/as-built/arteries.md`](../../../docs/as-built/arteries.md) | Incomplete by design: absence from it doesn't make a change safe |
| What to run before you push, and what each layer can and can't prove | [`docs/as-built/test-layers.md`](../../../docs/as-built/test-layers.md) | Checked against the commit it names |
| The exact behaviour of a `rig` command | `rig <command> --help` on the running binary, then `packages/cli/src/commands/` | The binary and the code win over any document |
| A subsystem in depth | [`docs/as-built/`](../../../docs/as-built/README.md) | Each module names the commit it was last checked against in `last-verified-against-source`; compare that marker with `git log` before relying on it |
| Rig spec, agent spec and other user-facing reference | [`docs/reference/`](../../../docs/reference/) | Ships to every user; if you find drift, fix it there |
| Which shipped skill covers a task | [`packages/daemon/specs/agents/shared/skills/core/openrig-skills/SKILL.md`](../../../packages/daemon/specs/agents/shared/skills/core/openrig-skills/SKILL.md) | The index of the skills that ship with OpenRig |
| How to open a good pull request, and what review looks like | [`CONTRIBUTING.md`](../../../CONTRIBUTING.md) | Current |

If none of these answers your question, search the code before inventing an answer. A missing map is worth an issue.

## Before you change an artery

If your diff touches anything in `arteries.md` (message delivery, launch and resume, the queue, rig identity, skill
projection, process observation, migrations, restore):

1. Read the artery row: what depends on it, and the past regressions listed there.
2. Describe the downstream effect in your pull request, not just the diff.
3. Add or extend a stub-agent scenario, or say precisely why the stub can't exercise it and what you ran instead.

## Test it

The short version is `npm run build`, `npm run lint` (type checks, then ESLint), `npm test`. `test-layers.md` has the
full ladder, including the stub-agent scenarios, which run the real CLI, daemon, tmux and SQLite with scripted agents
and no model cost.

- The scenario runner starts its own daemon and tmux server and drops your session's `TMUX` and daemon variables, so
  it won't touch the daemon your session runs on.
- A stub proves OpenRig's own plumbing, not how Claude Code or Codex behave. Say which you exercised.

## How we judge changes

OpenRig is a coordination layer for a trusted environment: it should help agents and people keep work flowing.

- A change that removes friction, or makes state more truthful, is usually welcome.
- OpenRig runs on agents working in context with tools. Before adding code for a behaviour, ask whether an agent with
  the right instructions and today's commands could do it. A skill or a page of guidance is often the better change.
  - Where to look: the capability map above, and the `agent-operated-workflows` skill, which ships in the
    `openrig-core` plugin (`packages/daemon/assets/plugins/openrig-core/skills/agent-operated-workflows/SKILL.md`).
- A change that adds a refusal, a prompt or a required step needs the concrete case in CONTRIBUTING.md: who is
  harmed, how, and what it costs everyone else.
- One concern per pull request. Keep the diff reviewable in one sitting.

## When the map is wrong

Fix it in the same pull request, or open an issue. Update a document's `last-verified-against-source` marker only when
you have actually checked it against that commit.
