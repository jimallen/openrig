---
name: delegating-work
description: "Use when you have a task and must decide WHO does it — yourself, a spawned subagent, or another agent in the topology that already holds the context. The rule: how much would a blank slate have to read in to do this correctly? A lot → route to a context-holding agent; a little → subagent; unsure → a real agent or yourself. NOT the mechanics of fanning out (that's dispatching-parallel-agents / subagent-driven-development) — this is the who/whether decision, and the failure mode that makes teams abandon subagents."
metadata:
  openrig:
    stage: field-captured
---

# Delegating work — who should do this task?

## The core question: context performance
Getting work done well is a context problem. The agent best suited to a task is **the one who already holds the context that task requires.** Before you spawn a subagent or grind it out yourself, ask who that is.

## The decision
**Ask: how much would a blank slate have to read in before it could do this correctly?**

- **A lot to read in → route to a real agent in the topology that already holds it.** This is what the role structure is FOR — reviewers, QA, implementers who have been on a project over time. An agent that already understands the work produces a better, safer result than any amount of briefing.
- **A little — a prompt plus light grounding is enough → spawn a subagent.**
- **Genuinely unsure → err toward a real agent, or do it yourself.**

## Default to single-agent execution when you already hold the context
Do not spawn a subagent out of habit for local searches, tracing, log scans, file reads, or bounded lookups when you already hold warm cached context. Each subagent starts cold (re-paying prefix and exploration costs) and adds wall-clock overhead; empirical harness evaluations (HarnessTax, arXiv:2612.05657) show subagent fan-out can multiply run cost 3×–24× and increase wall time without improving coding success, while unbriefed subagents routinely violate parent task constraints.

Reach for a subagent only when the payoff is concrete: genuine parallel breadth across independent targets that would blow up your own window, or strict fresh-context isolation (such as independent adversarial review).

## The invariant-propagation checklist (mandatory whenever you spawn a subagent)
Blank-slate subagents do not inherit your unstated rules — in empirical runs, parent agents omitted task constraints in three quarters of subagent prompts. Every subagent prompt MUST explicitly carry forward:
- **Negative constraints & forbidden actions:** what the subagent must NOT touch, edit, commit, push, restart, or call.
- **Scope boundaries:** exact files, commits/SHAs, directories, or systems in scope and out of scope.
- **Environment & access rules:** read-only vs. write expectations, offline/no-network bounds, and credential/sandbox constraints.
- **Verification & return contract:** what evidence to cite (`file:line`, command output, exact counts) and what format to return.

## The failure mode — the part that matters most
**Subagents start as blank slates, and you cannot anticipate everything they need to know.** Give one a task where there is a lot to understand and it will have blind spots it does not know it has — it will complete the task and **return a false conclusion**, not from weakness but because it lacked the context to know what "correct" even looked like.

This is the unknown-unknowns problem, and it is the single most common subagent failure: **a poorly-contextualized summary is worse than no summary, because it arrives looking like an answer.** Overreliance on subagents for context-heavy work causes more problems than it solves — and a team burned by it stops using subagents at all, which is the wrong correction. The fix is not "avoid subagents"; it is "match the task to the context it needs."

## The practical test
Before delegating to a blank slate, ask: **would a wrong-but-plausible answer here be detectable?** If the requester cannot check the result against something they already know — a citation they can open, a count they can re-run — the blind-spot risk is unacceptable, and that task belongs with an agent that holds the context.

## Worked examples
- **GOOD (→ subagent):** extract how four apps implement a UI mechanism, with `file:line` citations and an explicit instruction to report facts, not recommendations. Self-contained; the requester can verify the citations.
- **BAD to delegate blind (→ routed to the context-holder):** an independent security re-sweep of a rewritten git branch, where knowing which commit range must stay byte-identical, and that "lightly obfuscated real values" is the thing to hunt, takes a paragraph to explain and one sentence to get wrong. It went to the agent already holding the context.

## It generalizes
This is really **"route work to whoever holds the context,"** with subagents as the option for work that needs none. The audience is **every agent** — implementers and QA seats make this call as much as orchestrators do.

## Hand over intent, not instructions
Whoever does the work, give them the goal, why it matters, the context you hold and where to find more, then let
them decide how. When you have the requester's own words, pass them on instead of compressing them into a list of
steps. A capable agent with the goal builds better than one painting inside a narrow spec, which gets exactly what
was written and not what was wanted. Keep exact instructions for the few things that must be exact, and say why.

## Once you've decided
- Decided on subagents for 2+ independent tasks → `dispatching-parallel-agents` (the fan-out mechanics).
- Subagents executing a plan's independent tasks → `subagent-driven-development`.
- Routing to a real agent you will direct over multiple rounds → `directing-partner-agents`.
- The right context-holder is the human → `human-in-the-loop`.
