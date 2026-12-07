---
kind: as-built
title: Builder Command Card
status: active
last-verified-against-source: d5330ed0bb252a8d0cfc6f321833ddb8d917969e
last-updated: 2026-12-07
---
# Builder command card (workspaces-gvq0)
Set once per shell (Sparky `R=/home/jima/Work/openrig`, stu `R=/Users/jima/Code/openrig`):
`R=/home/jima/Work/openrig; SEAT=build-impl2; BEAD=workspaces-xxxx; W="$R/.rig-worktrees/$SEAT-$BEAD"`

## Git & worktrees (always `-c core.hooksPath=/dev/null` and `GIT_EDITOR=true`)
```sh
git -C "$R" -c core.hooksPath=/dev/null worktree add -b "$BEAD/$SEAT" "$W" release-7
cd "$W"
GIT_EDITOR=true git -c core.hooksPath=/dev/null rebase release-7          # or --continue / --abort
git add <file1> <file2> && git -c core.hooksPath=/dev/null commit -m "<bead>: <summary>"
# Standing rule: remove your worktree as soon as exec-cos confirms your commit is on release-7:
git -C "$R" -c core.hooksPath=/dev/null worktree remove "$W"
```
Never use `git add -A` / `git add .` or bare interactive rebase without `GIT_EDITOR=true`.

## Host load discipline (`heavy-run` + `--maxWorkers=2`)
Wrap every build, full lint, and multi-file vitest run in `heavy-run` (`~/.local/bin/heavy-run`)
with `--maxWorkers=2` on vitest so worker seats never thrash host load while gates/reviews run.

## Fast iteration loop (do NOT run full `npm run lint` after every small edit)
```sh
heavy-run npm run build -w packages/daemon                                # only when daemon src/ changed
npx tsc --noEmit -p packages/daemon/tsconfig.json                         # or cli / tui / ui
node scripts/check-daemon-test-types.mjs                                  # or npm run typecheck:cli-tests
(cd packages/daemon && heavy-run npx vitest run --maxWorkers=2 test/<file>.test.ts)
```
For single-file ESLint while iterating:
`NODE_OPTIONS="--max-old-space-size=8192" npx eslint --max-warnings 0 --no-warn-ignored -- packages/daemon/test/<file>.test.ts`

## Hand-back bar (run once on the final committed tip)
```sh
heavy-run npm run build
heavy-run npm run lint                                                    # all tsc + all eslint groups
(cd packages/daemon && heavy-run npx vitest run --maxWorkers=2 test/*census*.test.ts)
heavy-run npm run test:repo                                               # when touching scripts/docs/skills
```
Use `node scripts/lint-eslint.mjs --base release-7` if checking ESLint against `release-7` directly.

## Beads & queue hand-back (run `bd` from `$R/.workspaces`, NEVER inside a worktree)
```sh
TIP=$(git -C "$W" rev-parse --short HEAD)
(cd "$R/.workspaces" && bd note "$BEAD" "hand-back: branch $BEAD/$SEAT tip $TIP")
(cd "$R/.workspaces" && bd show "$BEAD" | tail -20)
```
Send queue/messages with a single-quoted heredoc so `rig-body-guard` never blocks shell expansion:
```sh
rig queue create --destination exec-cos@openrig --summary "$BEAD ready" --verify --body-file - <<'EOF'
<bead> ready: branch <branch>, tip <sha>, base <base-sha>; lint PASS; targeted + census tests PASS.
EOF
```
