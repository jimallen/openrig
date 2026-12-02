#!/usr/bin/env bash
# run-merge-gate.sh: deterministic, deduplicated merge gate for OpenRig (workspaces-bnxp).
#
# Requirements (workspaces-bnxp):
#   1. Run each lint/typecheck once (`npm run lint` already executes typecheck:prep, all 4
#      package tsc --noEmit checks, all 4 test typechecks, and lint:eslint — no duplicate
#      post-lint re-runs).
#   2. Fail fast ONLY on setup stages (build, lint). Test stages (test-repo, suite-daemon,
#      suite-cli, suite-tui) ALWAYS run to completion so the CoS sees the full failure list.
#   3. Run test-repo SERIALLY before CLI/TUI (build-testbed-cli-pack.test.mjs inside
#      test:repo invokes build-package.sh and rewrites dist/); run ONLY suite-cli and
#      suite-tui in parallel within the requested 1..6 heavy-run worker budget (serial when
#      --workers 1).
#   4. Enforce daemon census completeness (census_disk > 0 and census_ran == census_disk)
#      in the final exit code, and scrub OPENRIG_*/RIGGED_* env vars of any letter case.
#
# Usage:
#   scripts/run-merge-gate.sh --worktree <W> --log-dir <D> [--workers 1..6]
set -u

W=""
D=""
WORKERS="${MERGE_GATE_WORKERS:-6}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --worktree) W="$2"; shift 2 ;;
    --log-dir)  D="$2"; shift 2 ;;
    --workers)  WORKERS="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,20p' "$0"
      exit 0 ;;
    *)
      echo "run-merge-gate.sh: unknown argument: $1" >&2
      exit 2 ;;
  esac
done

if [ -z "$W" ]; then
  W="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
fi
if [ -z "$D" ]; then
  echo "run-merge-gate.sh: --log-dir <D> is required" >&2
  exit 2
fi
case "$WORKERS" in ''|*[!0-9]*) echo "run-merge-gate.sh: --workers must be an integer in 1..6" >&2; exit 2 ;; esac
if [ "$WORKERS" -lt 1 ] || [ "$WORKERS" -gt 6 ]; then
  echo "run-merge-gate.sh: --workers must be in 1..6 (heavy-run slot budget), got $WORKERS" >&2
  exit 2
fi

mkdir -p "$D" || exit 9

# Scrub live-daemon environment variables (including mixed-case suffixes) while keeping PATH.
while IFS= read -r v; do
  [ -n "$v" ] && unset "$v"
done <<EOF
$(env | awk -F= '$1 ~ /^(OPENRIG_|RIGGED_)[A-Za-z0-9_]*$/ { print $1 }')
EOF

export VITEST_MAX_WORKERS="$WORKERS"
export VITEST_MAX_FORKS="$WORKERS"

# Strictly enforce CLI_WORKERS + TUI_WORKERS <= WORKERS when running in parallel (WORKERS >= 2).
if [ "$WORKERS" -ge 2 ]; then
  CLI_WORKERS=$(( WORKERS / 2 ))
  TUI_WORKERS=$(( WORKERS - CLI_WORKERS ))
else
  CLI_WORKERS=1
  TUI_WORKERS=1
fi

load_str() {
  if [ -r /proc/loadavg ]; then
    cut -d' ' -f1-3 /proc/loadavg
  else
    sysctl -n vm.loadavg 2>/dev/null | tr -d '{}' | awk '{print $1, $2, $3}'
  fi
}

load1() {
  if [ -r /proc/loadavg ]; then
    cut -d' ' -f1 /proc/loadavg
  else
    sysctl -n vm.loadavg 2>/dev/null | tr -d '{}' | awk '{print $1}'
  fi
}

print_head_after() {
  cd "$W" || return 0
  echo "HEAD after: $(git rev-parse HEAD)  status lines: $(git status --porcelain | wc -l | tr -d ' ')  $(date -u +%FT%TZ)"
}

cd "$W" || exit 9
echo "HEAD before: $(git rev-parse HEAD)  status lines: $(git status --porcelain | wc -l | tr -d ' ')  $(date -u +%FT%TZ)  load $(load_str)"

# Setup stage 1: build (fail-fast)
BUILD_CMD="${MERGE_GATE_BUILD_CMD:-npm run build}"
bash -c "$BUILD_CMD" > "$D/build.log" 2>&1
rc_build=$?
echo "build exit=$rc_build  $(date -u +%TZ)  load $(load1)"
tail -4 "$D/build.log" | cut -c1-220
if [ "$rc_build" -ne 0 ]; then
  print_head_after
  exit "$rc_build"
fi

# Setup stage 2: lint (fail-fast; already covers all 4 tsc --noEmit, all 4 test typechecks, and lint:eslint)
LINT_CMD="${MERGE_GATE_LINT_CMD:-npm run lint}"
bash -c "$LINT_CMD" > "$D/lint.log" 2>&1
rc_lint=$?
echo "lint exit=$rc_lint  $(date -u +%TZ)  load $(load1)"
tail -4 "$D/lint.log" | cut -c1-220
if [ "$rc_lint" -ne 0 ]; then
  print_head_after
  exit "$rc_lint"
fi

# Test stage 1: test-repo runs SERIALLY before CLI/TUI (build-testbed-cli-pack.test.mjs invokes
# build-package.sh and rewrites dist/). Direct `npm run test:repo` avoids any fragile command parser.
if [ "${MERGE_GATE_TEST_REPO_CMD+set}" = "set" ]; then
  TEST_REPO_CMD="$MERGE_GATE_TEST_REPO_CMD"
  if [ -z "$TEST_REPO_CMD" ]; then
    echo "run-merge-gate.sh: MERGE_GATE_TEST_REPO_CMD must be non-empty" >&2
    print_head_after
    exit 2
  fi
else
  TEST_REPO_CMD="npm run test:repo"
fi
( cd "$W" || exit 9; bash -c "$TEST_REPO_CMD" ) > "$D/test-repo.log" 2>&1
rc_repo=$?
echo "test-repo exit=$rc_repo  $(date -u +%TZ)  load $(load1)"
tail -4 "$D/test-repo.log" | cut -c1-220

# Test stage 2: suite-daemon (runs with full WORKERS budget; NEVER aborts remaining test suites on failure)
DAEMON_CMD="${MERGE_GATE_DAEMON_CMD:-npx vitest run --maxWorkers=$WORKERS}"
( cd "$W/packages/daemon" || exit 9; bash -c "$DAEMON_CMD" ) > "$D/suite-daemon.log" 2>&1
rc_daemon=$?
echo "suite-daemon exit=$rc_daemon  $(date -u +%TZ)  load $(load1)"
grep -E '^ +(Test Files|Tests) ' "$D/suite-daemon.log" || true
grep -E ' FAIL ' "$D/suite-daemon.log" | sed 's/^ *//' | sort -u | cut -c1-220 | head -20 || true

# Test stage 3: suite-cli and suite-tui run in parallel when WORKERS >= 2 (CLI_WORKERS + TUI_WORKERS = WORKERS),
# or serially when WORKERS == 1 so total active workers never exceeds WORKERS.
CLI_CMD="${MERGE_GATE_CLI_CMD:-npx vitest run --maxWorkers=$CLI_WORKERS}"
TUI_CMD="${MERGE_GATE_TUI_CMD:-npx vitest run --maxWorkers=$TUI_WORKERS}"

if [ "$WORKERS" -ge 2 ]; then
  (
    cd "$W/packages/cli" || exit 9
    VITEST_MAX_WORKERS="$CLI_WORKERS" VITEST_MAX_FORKS="$CLI_WORKERS" bash -c "$CLI_CMD"
    rc=$?
    printf '%s %s %s\n' "$rc" "$(date -u +%TZ)" "$(load1)" > "$D/suite-cli.meta"
    exit "$rc"
  ) > "$D/suite-cli.log" 2>&1 &
  pid_cli=$!

  (
    cd "$W/packages/tui" || exit 9
    VITEST_MAX_WORKERS="$TUI_WORKERS" VITEST_MAX_FORKS="$TUI_WORKERS" bash -c "$TUI_CMD"
    rc=$?
    printf '%s %s %s\n' "$rc" "$(date -u +%TZ)" "$(load1)" > "$D/suite-tui.meta"
    exit "$rc"
  ) > "$D/suite-tui.log" 2>&1 &
  pid_tui=$!

  wait "$pid_cli"; rc_cli=$?
  wait "$pid_tui"; rc_tui=$?

  read -r _ ts_cli ld_cli < "$D/suite-cli.meta" 2>/dev/null || { ts_cli="$(date -u +%TZ)"; ld_cli="$(load1)"; }
  read -r _ ts_tui ld_tui < "$D/suite-tui.meta" 2>/dev/null || { ts_tui="$(date -u +%TZ)"; ld_tui="$(load1)"; }
  rm -f "$D/suite-cli.meta" "$D/suite-tui.meta"
else
  ( cd "$W/packages/cli" || exit 9; VITEST_MAX_WORKERS=1 VITEST_MAX_FORKS=1 bash -c "$CLI_CMD" ) > "$D/suite-cli.log" 2>&1
  rc_cli=$?
  ts_cli="$(date -u +%TZ)"; ld_cli="$(load1)"

  ( cd "$W/packages/tui" || exit 9; VITEST_MAX_WORKERS=1 VITEST_MAX_FORKS=1 bash -c "$TUI_CMD" ) > "$D/suite-tui.log" 2>&1
  rc_tui=$?
  ts_tui="$(date -u +%TZ)"; ld_tui="$(load1)"
fi

echo "suite-cli exit=$rc_cli  $ts_cli  load $ld_cli"
grep -E '^ +(Test Files|Tests) ' "$D/suite-cli.log" || true
grep -E ' FAIL ' "$D/suite-cli.log" | sed 's/^ *//' | sort -u | cut -c1-220 | head -20 || true

echo "suite-tui exit=$rc_tui  $ts_tui  load $ld_tui"
grep -E '^ +(Test Files|Tests) ' "$D/suite-tui.log" || true
grep -E ' FAIL ' "$D/suite-tui.log" | sed 's/^ *//' | sort -u | cut -c1-220 | head -20 || true

census_ran="$(grep -cE '(✓|❯|×) test/[^ ]*census[^ ]*\.test\.ts' "$D/suite-daemon.log" || true)"
census_disk="$(command ls "$W"/packages/daemon/test/*census*.test.ts 2>/dev/null | wc -l | tr -d ' ')"
echo "census files in the daemon run: $census_ran  of $census_disk on disk"
rc_census=0
if [ "$census_disk" -eq 0 ] || [ "$census_ran" -ne "$census_disk" ]; then
  echo "census check FAIL: observed $census_ran of $census_disk census files on disk"
  rc_census=1
fi

print_head_after

if [ "$rc_repo" -ne 0 ] || [ "$rc_daemon" -ne 0 ] || [ "$rc_cli" -ne 0 ] || [ "$rc_tui" -ne 0 ] || [ "$rc_census" -ne 0 ]; then
  exit 1
fi
exit 0
