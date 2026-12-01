#!/usr/bin/env bash
# run-merge-gate.sh: deterministic, deduplicated merge gate for OpenRig (workspaces-bnxp).
#
# Requirements (workspaces-bnxp):
#   1. Run each lint/typecheck once (`npm run lint` already executes typecheck:prep, all 4
#      package tsc --noEmit checks, all 4 test typechecks, and lint:eslint — no duplicate
#      post-lint re-runs).
#   2. Fail fast ONLY on setup stages (build, lint). Test stages (suite-daemon, test-repo,
#      suite-cli, suite-tui) ALWAYS run to completion so the CoS sees the full failure list.
#   3. Run test-repo, suite-cli, and suite-tui in parallel after suite-daemon within the
#      6-worker heavy-run slot budget (1 + 2 + 3 = 6 workers), stripping the redundant
#      leading daemon rebuild from test:repo so packages/daemon/dist is never overwritten
#      while cli/tui read it.
#   4. Preserve HEAD before/after, per-stage logs & exit lines, load per stage, and the
#      daemon census count line.
#
# Usage:
#   scripts/run-merge-gate.sh --worktree <W> --log-dir <D> [--workers 6]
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
case "$WORKERS" in ''|*[!0-9]*) echo "run-merge-gate.sh: --workers must be a positive integer" >&2; exit 2 ;; esac
if [ "$WORKERS" -lt 1 ]; then
  echo "run-merge-gate.sh: --workers must be >= 1" >&2
  exit 2
fi

mkdir -p "$D" || exit 9

# Scrub live-daemon environment variables while keeping PATH (portable across GNU/Linux and macOS BSD).
while IFS= read -r v; do
  [ -n "$v" ] && unset "$v"
done <<EOF
$(env | awk -F= '$1 ~ /^(OPENRIG_|RIGGED_)[A-Z0-9_]*$/ { print $1 }')
EOF

export VITEST_MAX_WORKERS="$WORKERS"
export VITEST_MAX_FORKS="$WORKERS"

# Parallel-tail worker split strictly inside the WORKERS slot budget (default 6 -> 1 + 2 + 3 = 6).
CLI_WORKERS=$(( WORKERS >= 6 ? 2 : 1 ))
TUI_WORKERS=$(( WORKERS >= 6 ? 3 : (WORKERS >= 3 ? WORKERS - 2 : 1) ))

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

# Test stage 1: suite-daemon (runs with full WORKERS budget; NEVER aborts remaining test suites on failure)
DAEMON_CMD="${MERGE_GATE_DAEMON_CMD:-npx vitest run --maxWorkers=$WORKERS}"
( cd "$W/packages/daemon" || exit 9; bash -c "$DAEMON_CMD" ) > "$D/suite-daemon.log" 2>&1
rc_daemon=$?
echo "suite-daemon exit=$rc_daemon  $(date -u +%TZ)  load $(load1)"
grep -E '^ +(Test Files|Tests) ' "$D/suite-daemon.log" || true
grep -E ' FAIL ' "$D/suite-daemon.log" | sed 's/^ *//' | sort -u | cut -c1-220 | head -20 || true

# Resolve test:repo without redundant daemon rebuild (Stage 1+2 already built packages/daemon/dist;
# avoids overwriting packages/daemon/dist while cli/tui run concurrently).
if [ -n "${MERGE_GATE_TEST_REPO_CMD:-}" ]; then
  TEST_REPO_CMD="$MERGE_GATE_TEST_REPO_CMD"
else
  TEST_REPO_CMD="$(node -e '
    const fs = require("node:fs");
    const cmd = JSON.parse(fs.readFileSync("package.json", "utf8")).scripts["test:repo"];
    const prefix = "npm run build -w packages/daemon && ";
    process.stdout.write(cmd.startsWith(prefix) ? cmd.slice(prefix.length) : "npm run test:repo");
  ')"
fi
CLI_CMD="${MERGE_GATE_CLI_CMD:-npx vitest run --maxWorkers=$CLI_WORKERS}"
TUI_CMD="${MERGE_GATE_TUI_CMD:-npx vitest run --maxWorkers=$TUI_WORKERS}"

# Test stage 2 (parallel tail inside the WORKERS slot budget: 1 + CLI_WORKERS + TUI_WORKERS <= WORKERS)
(
  cd "$W" || exit 9
  bash -c "$TEST_REPO_CMD"
  rc=$?
  printf '%s %s %s\n' "$rc" "$(date -u +%TZ)" "$(load1)" > "$D/test-repo.meta"
  exit "$rc"
) > "$D/test-repo.log" 2>&1 &
pid_repo=$!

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

wait "$pid_repo"; rc_repo=$?
wait "$pid_cli";  rc_cli=$?
wait "$pid_tui";  rc_tui=$?

read -r _ ts_repo ld_repo < "$D/test-repo.meta" 2>/dev/null || { ts_repo="$(date -u +%TZ)"; ld_repo="$(load1)"; }
echo "test-repo exit=$rc_repo  $ts_repo  load $ld_repo"
tail -4 "$D/test-repo.log" | cut -c1-220

read -r _ ts_cli ld_cli < "$D/suite-cli.meta" 2>/dev/null || { ts_cli="$(date -u +%TZ)"; ld_cli="$(load1)"; }
echo "suite-cli exit=$rc_cli  $ts_cli  load $ld_cli"
grep -E '^ +(Test Files|Tests) ' "$D/suite-cli.log" || true
grep -E ' FAIL ' "$D/suite-cli.log" | sed 's/^ *//' | sort -u | cut -c1-220 | head -20 || true

read -r _ ts_tui ld_tui < "$D/suite-tui.meta" 2>/dev/null || { ts_tui="$(date -u +%TZ)"; ld_tui="$(load1)"; }
echo "suite-tui exit=$rc_tui  $ts_tui  load $ld_tui"
grep -E '^ +(Test Files|Tests) ' "$D/suite-tui.log" || true
grep -E ' FAIL ' "$D/suite-tui.log" | sed 's/^ *//' | sort -u | cut -c1-220 | head -20 || true

rm -f "$D/test-repo.meta" "$D/suite-cli.meta" "$D/suite-tui.meta"

census_ran="$(grep -cE '(✓|❯|×) test/[^ ]*census[^ ]*\.test\.ts' "$D/suite-daemon.log" || true)"
census_disk="$(command ls "$W"/packages/daemon/test/*census*.test.ts 2>/dev/null | wc -l | tr -d ' ')"
echo "census files in the daemon run: $census_ran  of $census_disk on disk"

print_head_after

if [ "$rc_daemon" -ne 0 ] || [ "$rc_repo" -ne 0 ] || [ "$rc_cli" -ne 0 ] || [ "$rc_tui" -ne 0 ]; then
  exit 1
fi
exit 0
