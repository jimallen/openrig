#!/usr/bin/env bash
# run-merge-gate.sh: deterministic, deduplicated merge gate for OpenRig (workspaces-bnxp).
#
# Requirements (workspaces-bnxp):
#   1. Run each lint/typecheck once (`npm run lint` already executes typecheck:prep, all 4
#      package tsc --noEmit checks, all 4 test typechecks, ESLint, and Python checks — no duplicate
#      post-lint re-runs).
#   2. Fail fast ONLY on setup stages (build, Python wheel setup, lint). Test stages (test-repo, suite-daemon,
#      suite-cli, suite-tui) ALWAYS run to completion so the CoS sees the full failure list.
#   3. Run test-repo SERIALLY before CLI/TUI (build-testbed-cli-pack.test.mjs inside
#      test:repo invokes build-package.sh and rewrites dist/); run ONLY suite-cli and
#      suite-tui in parallel within the requested 1..6 heavy-run worker budget (serial when
#      --workers 1).
#   4. Enforce exact SET equality between distinct daemon census files observed in the run
#      and census files on disk (non-empty), reject empty/whitespace-only stage command
#      overrides, and drop EVERY env var starting with OPENRIG_ or RIGGED_ regardless of
#      suffix characters.
#
# Usage:
#   scripts/run-merge-gate.sh --worktree <W> --log-dir <D> [--workers 1..6] \
#     [--reach-only | --full] [--base <ref>] [--nightly-dir <dir>]
#     [--stage <name> [--expect-head <sha>]]
#
# One stage at a time (workspaces-r5ix2 + workspaces-w0jx7): --stage runs exactly one of select, build,
#   python-setup, lint, test-repo, suite-daemon, suite-daemon-1, suite-daemon-2, suite-cli, suite-tui,
#   census or verify-head and exits with its code, writing the same <stage>.log and lines as the full gate;
#   the lines also go to <stage>.out. suite-daemon-1 and suite-daemon-2 are vitest shards 1/2 and 2/2 of
#   the daemon suite (an override command gets the shard in MERGE_GATE_DAEMON_SHARD instead). suite-cli and
#   suite-tui each take their half of --workers. census reads every daemon log present (suite-daemon.log,
#   suite-daemon-1.log, suite-daemon-2.log). verify-head needs --expect-head <sha> and fails unless HEAD is
#   that sha with no status lines. Without --stage the gate runs all stages in sequence.
#   scripts/merge-gate-graph.mjs builds the Executable Decision Graphs that run the gate this way.
#
# Reaching-only slow-test selector (workspaces-qlw7 Parts 2-3 + workspaces-w0jx7):
#   ON by default (Jim 2026-12-18). Pass --full (or MERGE_GATE_REACH_ONLY=0) to run the
#   whole unnarrowed suite. Under default reach-only mode, scripts/gate-selector.mjs narrows
#   ONLY *.real.test.ts and *.integration.test.ts files to those reaching the change while
#   keeping build, lint, all tsc/check-daemon-test-types, test:repo, all *census*.test.ts,
#   and all fast unit tests, falling back to full suite on shared arteries, missing/RED/stale
#   (>26h) nightly reports, or any selector/HEAD-drift error.
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
W=""
D=""
WORKERS="${MERGE_GATE_WORKERS:-6}"
SAW_REACH_ONLY=0
SAW_FULL=0
BASE_REF="${MERGE_GATE_BASE:-}"
NIGHTLY_DIR="${MERGE_GATE_NIGHTLY_DIR:-}"
STAGE=""
EXPECT_HEAD=""

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --worktree)    W="$2"; shift 2 ;;
    --log-dir)     D="$2"; shift 2 ;;
    --workers)     WORKERS="$2"; shift 2 ;;
    --reach-only)  SAW_REACH_ONLY=1; shift ;;
    --full)        SAW_FULL=1; shift ;;
    --base)        BASE_REF="$2"; shift 2 ;;
    --nightly-dir) NIGHTLY_DIR="$2"; shift 2 ;;
    --stage)       STAGE="$2"; shift 2 ;;
    --expect-head) EXPECT_HEAD="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,42p' "$0"
      exit 0 ;;
    *)
      echo "run-merge-gate.sh: unknown argument: $1" >&2
      exit 2 ;;
  esac
done

MODE_ARGS=(resolve-mode)
if [[ "${MERGE_GATE_REACH_ONLY+set}" = "set" ]]; then
  MODE_ARGS+=(--env-reach-only "${MERGE_GATE_REACH_ONLY}")
fi
[[ "${SAW_FULL}" = "1" ]] && MODE_ARGS+=(--saw-full)
[[ "${SAW_REACH_ONLY}" = "1" ]] && MODE_ARGS+=(--saw-reach-only)
if ! REACH_ONLY="$(node "${SCRIPT_DIR}/gate-selection-plan.mjs" "${MODE_ARGS[@]}")"; then
  exit 2
fi

case "${STAGE}" in
  ''|select|build|python-setup|lint|test-repo|suite-daemon|suite-daemon-1|suite-daemon-2|suite-cli|suite-tui|census|verify-head) ;;
  *) echo "run-merge-gate.sh: unknown --stage: ${STAGE}" >&2; exit 2 ;;
esac
if [[ "${STAGE}" = "verify-head" ]] && ! [[ "${EXPECT_HEAD}" =~ ^[0-9a-f]{40}$ ]]; then
  echo "run-merge-gate.sh: --stage verify-head needs --expect-head <full 40-hex sha>" >&2
  exit 2
fi
if [[ -n "${EXPECT_HEAD}" ]] && [[ "${STAGE}" != "verify-head" ]]; then
  echo "run-merge-gate.sh: --expect-head is only for --stage verify-head" >&2
  exit 2
fi

if [[ -z "${W}" ]]; then
  W="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
fi
if [[ -z "${D}" ]]; then
  echo "run-merge-gate.sh: --log-dir <D> is required" >&2
  exit 2
fi
case "${WORKERS}" in ''|*[!0-9]*) echo "run-merge-gate.sh: --workers must be an integer in 1..6" >&2; exit 2 ;; *) : ;; esac
if [[ "${WORKERS}" -lt 1 ]] || [[ "${WORKERS}" -gt 6 ]]; then
  echo "run-merge-gate.sh: --workers must be in 1..6 (heavy-run slot budget), got ${WORKERS}" >&2
  exit 2
fi

# Validate and resolve stage command overrides (F2): any set override that is empty or
# whitespace-only fails closed (exit 2) before any stage runs.
resolve_cmd() {
  local var_name=$1 default_val=$2
  if [[ "${!var_name+set}" = "set" ]]; then
    local raw="${!var_name}"
    local trimmed
    trimmed="$(printf '%s' "${raw}" | awk '{$1=$1; print}')"
    if [[ -z "${trimmed}" ]]; then
      echo "run-merge-gate.sh: ${var_name} must not be empty or whitespace-only" >&2
      return 2
    fi
    printf '%s' "${raw}"
  else
    printf '%s' "${default_val}"
  fi
}

# Strictly enforce CLI_WORKERS + TUI_WORKERS <= WORKERS when running in parallel (WORKERS >= 2).
if [[ "${WORKERS}" -ge 2 ]]; then
  CLI_WORKERS=$(( WORKERS / 2 ))
  TUI_WORKERS=$(( WORKERS - CLI_WORKERS ))
else
  CLI_WORKERS=1
  TUI_WORKERS=1
fi

BUILD_CMD="$(resolve_cmd MERGE_GATE_BUILD_CMD "npm run build")" || exit $?
PYTHON_SETUP_CMD="$(resolve_cmd MERGE_GATE_PYTHON_SETUP_CMD "node scripts/run-python-lint.mjs --setup")" || exit $?
# workspaces-uhju: Stage 1 (npm run build) just built packages/daemon, so the gate's default
# lint and test-repo stages skip the duplicate daemon builds while running the exact same checks.
# run-typechecks.mjs owns the authoritative tsconfig list; when WORKERS >= 4 raise ESLint's
# memory cap to 24 GB (unless caller overrides) so daemon-test shards run concurrently with siblings.
if [[ "${WORKERS}" -ge 4 ]] && [[ -z "${LINT_ESLINT_MEMORY_GB:-}" ]]; then
  export LINT_ESLINT_MEMORY_GB=24
fi
LINT_CMD="$(resolve_cmd MERGE_GATE_LINT_CMD "node scripts/run-typechecks.mjs --concurrency ${WORKERS} && npm run lint:eslint && npm run lint:shell && npm run lint:python")" || exit $?
TEST_REPO_CMD="$(resolve_cmd MERGE_GATE_TEST_REPO_CMD "node scripts/run-test-repo.mjs --skip-daemon-build --concurrency ${WORKERS}")" || exit $?
# A shard stage runs its half of the daemon files with the full worker budget (the two shards run one after another).
DAEMON_SHARD=""
case "${STAGE}" in
  suite-daemon-1) DAEMON_SHARD="1/2" ;;
  suite-daemon-2) DAEMON_SHARD="2/2" ;;
  *) : ;;
esac
DAEMON_CMD="$(resolve_cmd MERGE_GATE_DAEMON_CMD "npx vitest run --maxWorkers=${WORKERS}${DAEMON_SHARD:+ --shard=${DAEMON_SHARD}}")" || exit $?
CLI_CMD="$(resolve_cmd MERGE_GATE_CLI_CMD "npx vitest run --maxWorkers=${CLI_WORKERS}")" || exit $?
TUI_CMD="$(resolve_cmd MERGE_GATE_TUI_CMD "npx vitest run --maxWorkers=${TUI_WORKERS}")" || exit $?

mkdir -p "${D}" || exit 9

# workspaces-qlw7 Parts 2-3 + workspaces-w0jx7: reaching-only slow-test selector (ON by default).
# When REACH_ONLY=0 (--full / MERGE_GATE_REACH_ONLY=0), DAEMON_CMD, CLI_CMD, and TUI_CMD remain
# byte-for-byte identical to the full suite above, and the gate logs mode=full explicitly.
# When REACH_ONLY=1 (default), scripts/gate-selector.mjs writes <log-dir>/gate-selection.json
# once (in --stage select for EDG graph runs, or at gate start for full-gate runs) and appends
# --exclude <pkgRel> flags ONLY for non-reaching slow (.real/.integration) files when the caller
# did not override that package's command. Any selector error, invalid JSON, or headRef drift fails
# closed to the full unnarrowed suite.
write_full_selection_json() {
  local json_file=$1 reason=$2 head_sha=""
  head_sha="$(git -C "${W}" rev-parse HEAD 2>/dev/null || true)"
  if ! node "${SCRIPT_DIR}/gate-selection-plan.mjs" \
    write-full \
    --json-out "${json_file}" \
    --reason "${reason}" \
    --expect-head "${head_sha}" 2>/dev/null; then
    rm -f "${json_file}"
  fi
}

append_excluded_args() {
  local base_cmd=$1 json_file=$2 pkg=$3 expected_head=${4:-}
  node "${SCRIPT_DIR}/gate-selection-plan.mjs" \
    append-excluded \
    --plan "${json_file}" \
    --pkg "${pkg}" \
    --base-cmd "${base_cmd}" \
    --expect-head "${expected_head}"
}

validate_selection_json() {
  local json_file=$1 expected_head=${2:-}
  node "${SCRIPT_DIR}/gate-selection-plan.mjs" \
    validate \
    --plan "${json_file}" \
    --expect-head "${expected_head}"
}

print_gate_mode_line() {
  local json_file="${D}/gate-selection.json" cur_head=""
  if [[ "${REACH_ONLY}" = "0" ]]; then
    node "${SCRIPT_DIR}/gate-selection-plan.mjs" summarize --plan "${json_file}" --requested-full 2>/dev/null \
      || echo "gate-mode: full (explicit --full / MERGE_GATE_REACH_ONLY=0; excluded 0 slow files)"
    return 0
  fi
  cur_head="$(git -C "${W}" rev-parse HEAD 2>/dev/null || true)"
  node "${SCRIPT_DIR}/gate-selection-plan.mjs" summarize --plan "${json_file}" --expect-head "${cur_head}" 2>/dev/null \
    || echo "gate-mode: full (unreadable gate-selection.json; excluded 0 slow files)"
}

run_select_stage() {
  local rc_sel val_err cur_head=""
  if [[ "${REACH_ONLY}" = "0" ]]; then
    {
      echo "gate-selector: mode=full (explicit --full / MERGE_GATE_REACH_ONLY=0)"
      echo "gate-selector: NOT RUN: 0 slow files (full suite requested)"
    } > "${D}/gate-selection.txt"
    cat "${D}/gate-selection.txt"
    write_full_selection_json "${D}/gate-selection.json" "explicit --full / MERGE_GATE_REACH_ONLY=0"
    print_gate_mode_line
    return 0
  fi
  local selector_args=(--worktree "${W}" --json-out "${D}/gate-selection.json")
  [[ -n "${BASE_REF}" ]] && selector_args+=(--base "${BASE_REF}")
  [[ -n "${NIGHTLY_DIR}" ]] && selector_args+=(--nightly-dir "${NIGHTLY_DIR}")
  node "${SCRIPT_DIR}/gate-selector.mjs" "${selector_args[@]}" > "${D}/gate-selection.txt"
  rc_sel=$?
  cat "${D}/gate-selection.txt"
  if [[ "${rc_sel}" -ne 0 ]]; then
    echo "gate-selector: fallback: selector error (exit ${rc_sel}); running full suite" | tee -a "${D}/gate-selection.txt" >&2
    write_full_selection_json "${D}/gate-selection.json" "selector error (exit ${rc_sel})"
    print_gate_mode_line
    return 0
  fi
  cur_head="$(git -C "${W}" rev-parse HEAD 2>/dev/null || true)"
  if ! val_err="$(validate_selection_json "${D}/gate-selection.json" "${cur_head}" 2>&1)"; then
    echo "gate-selector: fallback: selector error (invalid gate-selection.json); running full suite" | tee -a "${D}/gate-selection.txt" >&2
    write_full_selection_json "${D}/gate-selection.json" "selector error (invalid gate-selection.json: ${val_err})"
    print_gate_mode_line
    return 0
  fi
  print_gate_mode_line
  return 0
}

apply_selection_to_suite_cmds() {
  if [[ "${REACH_ONLY}" != "1" ]]; then
    return 0
  fi
  if [[ ! -f "${D}/gate-selection.json" ]]; then
    run_select_stage
  fi
  local cur_head="" val_err="" next_daemon next_cli next_tui parse_ok=1
  cur_head="$(git -C "${W}" rev-parse HEAD 2>/dev/null || true)"
  if ! val_err="$(validate_selection_json "${D}/gate-selection.json" "${cur_head}" 2>&1)"; then
    if [[ "${val_err}" == *"HEAD_DRIFT:"* ]]; then
      echo "gate-selector: fallback: stale gate-selection.json headRef mismatch; running full suite" >&2
    else
      echo "gate-selector: fallback: selector error (invalid gate-selection.json); running full suite" >&2
    fi
    return 0
  fi
  next_daemon="${DAEMON_CMD}"
  next_cli="${CLI_CMD}"
  next_tui="${TUI_CMD}"
  if [[ "${MERGE_GATE_DAEMON_CMD+set}" != "set" ]]; then
    if ! next_daemon="$(append_excluded_args "${DAEMON_CMD}" "${D}/gate-selection.json" daemon "${cur_head}")" || [[ -z "${next_daemon}" ]]; then parse_ok=0; fi
  fi
  if [[ "${parse_ok}" = "1" ]] && [[ "${MERGE_GATE_CLI_CMD+set}" != "set" ]]; then
    if ! next_cli="$(append_excluded_args "${CLI_CMD}" "${D}/gate-selection.json" cli "${cur_head}")" || [[ -z "${next_cli}" ]]; then parse_ok=0; fi
  fi
  if [[ "${parse_ok}" = "1" ]] && [[ "${MERGE_GATE_TUI_CMD+set}" != "set" ]]; then
    if ! next_tui="$(append_excluded_args "${TUI_CMD}" "${D}/gate-selection.json" tui "${cur_head}")" || [[ -z "${next_tui}" ]]; then parse_ok=0; fi
  fi
  if [[ "${parse_ok}" = "1" ]]; then
    DAEMON_CMD="${next_daemon}"
    CLI_CMD="${next_cli}"
    TUI_CMD="${next_tui}"
  else
    echo "gate-selector: fallback: selector error (invalid gate-selection.json); running full suite" >&2
  fi
}

if [[ -z "${STAGE}" ]]; then
  run_select_stage
  apply_selection_to_suite_cmds
fi

export VITEST_MAX_WORKERS="${WORKERS}"
export VITEST_MAX_FORKS="${WORKERS}"

# Execute a shell stage with EVERY env variable whose name starts with OPENRIG_ or RIGGED_
# removed by prefix match (F5), including non-identifier names like OPENRIG_bad.name or
# RIGGED_bad-name that bash `unset` cannot remove.
run_scrubbed() {
  local cmd=$1
  node -e '
    const { spawnSync } = require("node:child_process");
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (k.startsWith("OPENRIG_") || k.startsWith("RIGGED_") || k === "FORCE_COLOR") continue;
      env[k] = v;
    }
    env.NO_COLOR = "1";
    const r = spawnSync("bash", ["-c", process.argv[1]], { stdio: "inherit", env });
    if (r.error) {
      console.error(r.error.message);
      process.exit(127);
    }
    process.exit(r.status === null ? 128 : r.status);
  ' "${cmd}"
}

load_str() {
  if [[ -r /proc/loadavg ]]; then
    cut -d' ' -f1-3 /proc/loadavg
  else
    local load
    load=$(sysctl -n vm.loadavg 2>/dev/null) || return $?
    printf '%s\n' "${load}" | awk '{gsub(/[{}]/, ""); print $1, $2, $3}'
  fi
}

load1() {
  if [[ -r /proc/loadavg ]]; then
    cut -d' ' -f1 /proc/loadavg
  else
    local load
    load=$(sysctl -n vm.loadavg 2>/dev/null) || return $?
    printf '%s\n' "${load}" | awk '{gsub(/[{}]/, ""); print $1}'
  fi
}

head_status() {
  local head status timestamp
  head=$(git rev-parse HEAD) || return $?
  status=$(git status --porcelain) || return $?
  timestamp=$(date -u +%FT%TZ) || return $?
  if [[ -z "${status}" ]]; then status=0; else status=$(printf '%s\n' "${status}" | awk 'END {print NR}'); fi
  printf 'HEAD %s: %s  status lines: %s  %s' "$1" "${head}" "${status}" "${timestamp}"
}
print_head_after() {
  cd "${W}" || return 0
  head_status after
  echo
}

# Stage functions (workspaces-r5ix2). The full gate below calls them in today's order; --stage <name> runs exactly
# one of them, so an Executable Decision Graph can run the gate a stage per node and resume from a failed stage
# without repeating the green ones. Every stage writes the same log file and prints the same lines in both modes.

# A setup stage (build, python-setup, lint): run, log to <name>.log, print the exit line and the log's tail.
run_setup_stage() {
  local name=$1 cmd=$2 rc timestamp load log_tail
  run_scrubbed "${cmd}" > "${D}/${name}.log" 2>&1
  rc=$?
  timestamp=$(date -u +%TZ)
  load=$(load1)
  echo "${name} exit=${rc}  ${timestamp}  load ${load}"
  log_tail=$(tail -4 "${D}/${name}.log")
  printf '%s\n' "${log_tail}" | cut -c1-220
  return "${rc}"
}

# Test stage 1: test-repo runs SERIALLY before daemon/CLI/TUI (build-testbed-cli-pack.test.mjs invokes
# build-package.sh and rewrites dist/).
run_test_repo_stage() {
  local rc timestamp load log_tail
  ( cd "${W}" || exit 9; run_scrubbed "${TEST_REPO_CMD}" ) > "${D}/test-repo.log" 2>&1
  rc=$?
  timestamp=$(date -u +%TZ)
  load=$(load1)
  echo "test-repo exit=${rc}  ${timestamp}  load ${load}"
  log_tail=$(tail -4 "${D}/test-repo.log")
  printf '%s\n' "${log_tail}" | cut -c1-220
  return "${rc}"
}

# The exit line, vitest counts and FAIL lines of one finished suite log.
report_suite() {
  local name=$1 rc=$2 ts=$3 ld=$4
  echo "${name} exit=${rc}  ${ts}  load ${ld}"
  grep -E '^ +(Test Files|Tests) ' "${D}/${name}.log" || true
  grep -E ' FAIL ' "${D}/${name}.log" | sed 's/^ *//' | sort -u | cut -c1-220 | head -20 || true
}

# Test stage 2: suite-daemon (runs with full WORKERS budget; NEVER aborts remaining test suites on failure).
# With a name (suite-daemon-1 or suite-daemon-2) it runs that shard: DAEMON_CMD already carries --shard.
run_daemon_stage() {
  local name=${1:-suite-daemon} rc timestamp load
  ( cd "${W}/packages/daemon" || exit 9; MERGE_GATE_DAEMON_SHARD="${DAEMON_SHARD}" run_scrubbed "${DAEMON_CMD}" ) > "${D}/${name}.log" 2>&1
  rc=$?
  timestamp=$(date -u +%TZ)
  load=$(load1)
  report_suite "${name}" "${rc}" "${timestamp}" "${load}"
  return "${rc}"
}

# One of the CLI or TUI suites on its own, with its share of the worker budget (CLI_WORKERS / TUI_WORKERS), so two
# graph nodes running them side by side together use at most WORKERS, as the full gate's parallel block does.
run_one_suite_stage() {
  local name=$1 pkg=$2 workers=$3 cmd=$4 rc timestamp load
  ( cd "${W}/packages/${pkg}" || exit 9; VITEST_MAX_WORKERS="${workers}" VITEST_MAX_FORKS="${workers}" run_scrubbed "${cmd}" ) > "${D}/${name}.log" 2>&1
  rc=$?
  timestamp=$(date -u +%TZ)
  load=$(load1)
  report_suite "${name}" "${rc}" "${timestamp}" "${load}"
  return "${rc}"
}

# F3: compare the EXACT SET of distinct observed census file paths against the set on disk.
# Strip ANSI SGR sequences first so colored vitest output never hides a census file line,
# and sort both sets with LC_ALL=C so locale collation (e.g. en_US.UTF-8 ignoring `-`) never
# disagrees with JS UTF-16 code-point order (host-wiring vs hosts-registry).
# The observed set is the union over every daemon log present: the full gate's suite-daemon.log, or the two shard
# logs of a graph run (workspaces-r5ix2), so the check still fails when a census file ran in neither shard.
# With "bound" (the --stage census of a graph run, workspaces-r5ix2 review F1) it also fails unless the logs it reads
# are the whole daemon run (suite-daemon, or both shards) and each one's <stage>.exit says 0 and is not older than
# its log: --stage clears a stage's .exit before it runs, so a halted, killed or still-running shard never counts.
run_census_stage() {
  local mode=${1:-} observed_set disk_set census_ran census_disk log logs=() names=() unbound=0 code
  for log in suite-daemon suite-daemon-1 suite-daemon-2; do
    if [[ -f "${D}/${log}.log" ]]; then logs+=("${D}/${log}.log"); names+=("${log}"); fi
  done
  if [[ "${#logs[@]}" -eq 0 ]]; then
    echo "census reads: no daemon log"
  else
    echo "census reads: ${logs[*]}"
  fi
  if [[ "${mode}" == bound ]]; then
    if [[ ! -f "${D}/suite-daemon.log" ]] && { [[ ! -f "${D}/suite-daemon-1.log" ]] || [[ ! -f "${D}/suite-daemon-2.log" ]]; }; then
      echo "census check FAIL: no whole daemon run to read (suite-daemon, or both suite-daemon-1 and suite-daemon-2)"
      unbound=1
    fi
    for log in ${names[@]+"${names[@]}"}; do
      code=""
      if [[ -f "${D}/${log}.exit" ]] && [[ ! "${D}/${log}.log" -nt "${D}/${log}.exit" ]]; then
        read -r code < "${D}/${log}.exit" || code=""
      fi
      if [[ "${code}" != 0 ]]; then
        echo "census check FAIL: ${log} did not finish green in this attempt (exit marker: ${code:-absent or older than its log})"
        unbound=1
      fi
    done
  fi
  observed_set="$(node -e '
    const fs = require("node:fs");
    const matches = new Set();
    for (const file of process.argv.slice(1)) {
      const text = fs.readFileSync(file, "utf8").replace(/\x1b\[[0-9;]*m/g, "");
      for (const line of text.split("\n")) {
        const m = /(?:✓|❯|×)\s+(test\/\S*census\S*\.test\.ts)\b/.exec(line);
        if (m) matches.add(m[1]);
      }
    }
    for (const file of [...matches].sort()) console.log(file);
  ' ${logs[@]+"${logs[@]}"} 2>/dev/null | LC_ALL=C sort -u || true)"
  disk_set="$(cd "${W}/packages/daemon" && command ls test/*census*.test.ts 2>/dev/null | LC_ALL=C sort -u || true)"
  census_ran="$(printf '%s\n' "${observed_set}" | awk 'NF { n++ } END { print n + 0 }')"
  census_disk="$(printf '%s\n' "${disk_set}" | awk 'NF { n++ } END { print n + 0 }')"
  echo "census files in the daemon run: ${census_ran}  of ${census_disk} on disk"
  if [[ "${census_disk}" -eq 0 ]] || [[ "${observed_set}" != "${disk_set}" ]]; then
    echo "census check FAIL: observed distinct set (${census_ran}) does not match disk set (${census_disk})"
    return 1
  fi
  return "${unbound}"
}

# verify-head: the worktree is at exactly --expect-head with no status lines. A graph runs it first and last in
# each part, so a part that starts on the wrong commit, or a tree that a stage changed, halts the graph.
run_verify_head_stage() {
  local head status
  head_status now || { echo "verify-head FAIL: HEAD or status unreadable"; return 1; }
  echo
  head=$(git rev-parse HEAD) || return 1
  status=$(git status --porcelain) || return 1
  if [[ "${head}" != "${EXPECT_HEAD}" ]]; then
    echo "verify-head FAIL: HEAD ${head} is not the expected ${EXPECT_HEAD}"
    return 1
  fi
  if [[ -n "${status}" ]]; then
    echo "verify-head FAIL: the worktree has status lines"
    return 1
  fi
  echo "verify-head ok: ${head}, clean"
  return 0
}

cd "${W}" || exit 9

if [[ -n "${STAGE}" ]]; then
  # The stage's printed lines (exit line, counts, FAIL lines, the census "N  of N on disk" line) also go to
  # <log-dir>/<stage>.out, so a graph run leaves them in the log dir as the full gate's output does.
  # The stage's old exit marker goes first: a run killed before it records one (an EDG timeout) leaves none, never
  # an earlier attempt's 0 (workspaces-r5ix2 review F1).
  rm -f "${D}/${STAGE}.exit"
  {
  case "${STAGE}" in
    select)       run_select_stage ;;
    build)        run_setup_stage build "${BUILD_CMD}" ;;
    python-setup) run_setup_stage python-setup "${PYTHON_SETUP_CMD}" ;;
    lint)         run_setup_stage lint "${LINT_CMD}" ;;
    test-repo)    run_test_repo_stage ;;
    suite-daemon) apply_selection_to_suite_cmds; run_daemon_stage ;;
    suite-daemon-1|suite-daemon-2) apply_selection_to_suite_cmds; run_daemon_stage "${STAGE}" ;;
    suite-cli)    apply_selection_to_suite_cmds; run_one_suite_stage suite-cli cli "${CLI_WORKERS}" "${CLI_CMD}" ;;
    suite-tui)    apply_selection_to_suite_cmds; run_one_suite_stage suite-tui tui "${TUI_WORKERS}" "${TUI_CMD}" ;;
    census)       run_census_stage bound ;;
    verify-head)  run_verify_head_stage ;;
    *)            exit 2 ;;  # unreachable: the stage name was checked before any stage ran
  esac
  } > "${D}/${STAGE}.out"
  rc_stage=$?
  cat "${D}/${STAGE}.out"
  # <stage>.exit lets the chain runner (scripts/merge-gate-graph.mjs) see a stage's code without parsing receipts.
  printf '%s\n' "${rc_stage}" > "${D}/${STAGE}.exit"
  exit "${rc_stage}"
fi

head_status before || printf 'HEAD before: unavailable'
load=$(load_str) || exit 9
printf '  load %s\n' "${load}"

# Setup stage 1: build (fail-fast)
run_setup_stage build "${BUILD_CMD}"
rc_build=$?
if [[ "${rc_build}" -ne 0 ]]; then
  print_head_after
  exit "${rc_build}"
fi

# Setup stage 2: prime the hash-locked Python wheelhouse before offline checks.
run_setup_stage python-setup "${PYTHON_SETUP_CMD}"
rc_python_setup=$?
if [[ "${rc_python_setup}" -ne 0 ]]; then
  print_head_after
  exit "${rc_python_setup}"
fi

# Setup stage 3: lint (fail-fast; covers all package/test typechecks, ESLint, ShellCheck, and Python checks)
run_setup_stage lint "${LINT_CMD}"
rc_lint=$?
if [[ "${rc_lint}" -ne 0 ]]; then
  print_head_after
  exit "${rc_lint}"
fi

run_test_repo_stage
rc_repo=$?

run_daemon_stage
rc_daemon=$?

# Test stage 3: suite-cli and suite-tui run in parallel when WORKERS >= 2 (CLI_WORKERS + TUI_WORKERS = WORKERS),
# or serially when WORKERS == 1 so total active workers never exceeds WORKERS.
if [[ "${WORKERS}" -ge 2 ]]; then
  (
    cd "${W}/packages/cli" || exit 9
    VITEST_MAX_WORKERS="${CLI_WORKERS}" VITEST_MAX_FORKS="${CLI_WORKERS}" run_scrubbed "${CLI_CMD}"
    rc=$?
    timestamp=$(date -u +%TZ)
    load=$(load1)
    printf '%s %s %s\n' "${rc}" "${timestamp}" "${load}" > "${D}/suite-cli.meta"
    exit "${rc}"
  ) > "${D}/suite-cli.log" 2>&1 &
  pid_cli=$!

  (
    cd "${W}/packages/tui" || exit 9
    VITEST_MAX_WORKERS="${TUI_WORKERS}" VITEST_MAX_FORKS="${TUI_WORKERS}" run_scrubbed "${TUI_CMD}"
    rc=$?
    timestamp=$(date -u +%TZ)
    load=$(load1)
    printf '%s %s %s\n' "${rc}" "${timestamp}" "${load}" > "${D}/suite-tui.meta"
    exit "${rc}"
  ) > "${D}/suite-tui.log" 2>&1 &
  pid_tui=$!

  wait "${pid_cli}"; rc_cli=$?
  wait "${pid_tui}"; rc_tui=$?

  read -r _ ts_cli ld_cli < "${D}/suite-cli.meta" 2>/dev/null || { ts_cli="$(date -u +%TZ)"; ld_cli="$(load1)"; }
  read -r _ ts_tui ld_tui < "${D}/suite-tui.meta" 2>/dev/null || { ts_tui="$(date -u +%TZ)"; ld_tui="$(load1)"; }
  rm -f "${D}/suite-cli.meta" "${D}/suite-tui.meta"
else
  ( cd "${W}/packages/cli" || exit 9; VITEST_MAX_WORKERS=1 VITEST_MAX_FORKS=1 run_scrubbed "${CLI_CMD}" ) > "${D}/suite-cli.log" 2>&1
  rc_cli=$?
  ts_cli="$(date -u +%TZ)"; ld_cli="$(load1)"

  ( cd "${W}/packages/tui" || exit 9; VITEST_MAX_WORKERS=1 VITEST_MAX_FORKS=1 run_scrubbed "${TUI_CMD}" ) > "${D}/suite-tui.log" 2>&1
  rc_tui=$?
  ts_tui="$(date -u +%TZ)"; ld_tui="$(load1)"
fi

report_suite suite-cli "${rc_cli}" "${ts_cli}" "${ld_cli}"
report_suite suite-tui "${rc_tui}" "${ts_tui}" "${ld_tui}"

run_census_stage
rc_census=$?

print_gate_mode_line
print_head_after

if [[ "${rc_repo}" -ne 0 ]] || [[ "${rc_daemon}" -ne 0 ]] || [[ "${rc_cli}" -ne 0 ]] || [[ "${rc_tui}" -ne 0 ]] || [[ "${rc_census}" -ne 0 ]]; then
  exit 1
fi
exit 0
