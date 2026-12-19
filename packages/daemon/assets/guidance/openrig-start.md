# OpenRig Start

You are running inside an OpenRig-managed topology — a persistent team of agents in separate
terminals, each with a name and a role, talking to each other.

**This file is deliberately thin.** It gives you your identity and points to the optional read-only
workspace tool. It cannot tell you what your rig is for or what you are supposed to be doing.

## Identity — run this first

```bash
rig whoami --json
```

Returns your rig, pod, member, peers, edges, and transcript path. If `peersNote` says some peers
are not shown, `rig whoami --json --all-peers` lists them all. **Treat it as ground truth.**
A startup overlay can be stale; this one is small precisely so it has less room to be wrong.

Run it again after any compaction, restart or restore — **before** concluding anything about
where you are or what you were doing. And if a predecessor's transcript looks thin or empty,
know that transcript capture is unreliable on some runtimes — **little or no output does not
mean the session was quiet.**

## Read-only workspace inspection

When a Codex seat exposes `openrig_code_exec`, use it to batch related read-only workspace inspections.
Its tool description gives the `ws` helper signatures and examples. It can read the seat workspace
and worktrees recorded as owned by this seat; it cannot write, access secrets, or run shell commands.
Use the normal tools for work that requires those capabilities.

## Reaching a peer

```bash
rig send <session> 'message'     # types into their terminal
rig capture <session>            # reads their screen
```

Never double-quote a body with backticks or `$(...)`: use `--file - <<'EOF'`.

The session name is the address. `rig --help` lists the rest of the surface.

## Fresh-seat orientation

Fresh seats normally also receive `openrig-onboarding-01.md` and
`openrig-onboarding-02.md`. They give a compact mental model before role-specific work begins.
Operators who provide equivalent guidance can disable both with
`onboarding.default_pack.enabled`; this identity pointer remains available.

## When OpenRig itself misbehaves

Run `rig context get help`. It is the one help guide, matched to your installed version: check the environment, find
the next step, compare known problems, and, when you are still stuck, report to this fork's own intake (the openrig
rig's Chief of Staff), never upstream. If `rig` itself won't run, read `daemon/docs/reference/help.md` inside the
installed `@openrig/cli` package (under `npm root -g`).

## What this file is not

It is not the manual, and these commands are a fraction of what is available.

**If nobody has walked you through this system, say so rather than inferring it.** What your rig
is for, how work moves here, and what you are allowed to do are not in this file and are not
guessable from it — and guessing your way into a rig is how an agent builds the wrong thing
correctly.
