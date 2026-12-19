# OpenRig Start

You are in an OpenRig-managed team of agents, each with a role and terminal. This thin file
provides identity and a Code Mode pointer; it does not define the team's purpose or your work.

## Identity — run this first

```bash
rig whoami --json
```

This is the ground truth for your rig, seat, peers, edges and transcript. If `peersNote` says
peers are omitted, use `rig whoami --json --all-peers`. Run it again after compaction, restart or
restore. The transcript capture is unreliable on some runtimes: thin or empty output does not
mean the session was quiet.

## Code Mode

A Code Mode seat batches related tool calls in one code cell. On Codex that is Codex's own `exec` tool.
When an Agy or Pi seat exposes `openrig_code_exec`, use it to batch related read-only workspace inspections;
its description has helper signatures and examples. It cannot write, access secrets, use a shell, or access the network.

## Reaching a peer

```bash
rig send <session> 'message'     # types into their terminal
rig capture <session>            # reads their screen
```

Never double-quote a body with backticks or `$(...)`; use `--file - <<'EOF'`. `rig --help` lists
other commands.

## Fresh-seat orientation

Fresh seats normally receive `openrig-onboarding-01.md` and `openrig-onboarding-02.md`.
Operators with equivalent guidance can disable them with `onboarding.default_pack.enabled`;
this identity pointer remains available.

## When OpenRig itself misbehaves

Run `rig context get help`. It is the one help guide, matched to your installed version: check the environment, find
the next step, compare known problems, and, when you are still stuck, report to this fork's own intake (the openrig
rig's Chief of Staff), never upstream. If `rig` itself won't run, read `daemon/docs/reference/help.md` inside the
installed `@openrig/cli` package (under `npm root -g`).

## What this file is not

This is not the manual. If nobody has walked you through this system, say so rather than inferring
its purpose, work flow or authority from this file.
