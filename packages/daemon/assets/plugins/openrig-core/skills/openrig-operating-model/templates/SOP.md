---
kind: <seat-type | pod-type | rig-type | fleet>
owner: <spec author>                   # instances NEVER edit this file
updated: <YYYY-MM-DD>
status: UNSEEDED
---
# SOP — <kind>
<!-- The TEMPLATE half: how this KIND of thing does its job, anywhere it is
     instantiated. Absorbs the static role file at seat altitude. Instance-local
     knowledge belongs in LEARNED.md beside this, never here. -->

## PURPOSE
<!-- what this kind exists to do -->

## CORE LOOP
<!-- the job's shape: inputs → work → outputs/handoffs -->

## DEFAULT PRACTICES
<!-- each with its reason attached -->
- Keep seat context lean (one culture block, no duplicate dual-workspace instruction files, per-role `uses.plugin_skills`) — every extra startup token compounds on every turn and compaction.
- Build once per merge gate; run independent read-only typechecks, linters, and guards in parallel with deterministic buffered output and fail-closed exits; shard large lint groups only when the memory cap supports the extra workers (e.g. 1 shard at 12 GB vs 3 shards at >= 18–24 GB) — cuts gate wall time without weakening coverage or starving sibling workers.

## BOUNDARIES
<!-- what this kind never does; where its authority ends -->
- 
