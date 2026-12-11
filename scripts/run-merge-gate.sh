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
#     [--reach-only] [--base <ref>] [--nightly-dir <dir>]
#
# Opt-in reaching-only slow-test selector (workspaces-qlw7 Parts 2-3):
#   Ships OFF by default so run-merge-gate.sh runs the exact full suite unchanged.
#   Pass --reach-only (or MERGE_GATE_REACH_ONLY=1) to narrow ONLY *.real.test.ts and
#   *.integration.test.ts files via scripts/gate-selector.mjs while keeping build,
#   lint, all tsc/check-daemon-test-types, test:repo, all *census*.test.ts, and all
#   fast unit tests, falling back to full suite on shared arteries or red/stale (>26h)
#   nightly reports.
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
W=""
D=""
WORKERS="${MERGE_GATE_WORKERS:-6}"
REACH_ONLY="${MERGE_GATE_REACH_ONLY:-0}"
BASE_REF="${MERGE_GATE_BASE:-}"
NIGHTLY_DIR="${MERGE_GATE_NIGHTLY_DIR:-}"

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --worktree)    W="$2"; shift 2 ;;
    --log-dir)     D="$2"; shift 2 ;;
    --workers)     WORKERS="$2"; shift 2 ;;
    --reach-only)  REACH_ONLY="1"; shift ;;
    --base)        BASE_REF="$2"; shift 2 ;;
    --nightly-dir) NIGHTLY_DIR="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,31p' "$0"
      exit 0 ;;
    *)
      echo "run-merge-gate.sh: unknown argument: $1" >&2
      exit 2 ;;
  esac
done

case "${REACH_ONLY}" in
  0|1) ;;
  *) echo "run-merge-gate.sh: MERGE_GATE_REACH_ONLY must be 0 or 1, got ${REACH_ONLY}" >&2; exit 2 ;;
esac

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
DAEMON_CMD="$(resolve_cmd MERGE_GATE_DAEMON_CMD "npx vitest run --maxWorkers=${WORKERS}")" || exit $?
CLI_CMD="$(resolve_cmd MERGE_GATE_CLI_CMD "npx vitest run --maxWorkers=${CLI_WORKERS}")" || exit $?
TUI_CMD="$(resolve_cmd MERGE_GATE_TUI_CMD "npx vitest run --maxWorkers=${TUI_WORKERS}")" || exit $?

mkdir -p "${D}" || exit 9

# workspaces-qlw7 Parts 2-3: explicit opt-in slow-test selector (OFF by default).
# When REACH_ONLY=0 (default), DAEMON_CMD, CLI_CMD, and TUI_CMD remain byte-for-byte
# identical to the full suite above. When REACH_ONLY=1, run scripts/gate-selector.mjs
# and append --exclude <pkgRel> flags ONLY for non-reaching slow (.real/.integration)
# files when the caller did not override that package's command.
append_excluded_args() {
  local base_cmd=$1 json_file=$2 pkg=$3
  node - "${base_cmd}" "${json_file}" "${pkg}" <<'GATE_JS'
    const fs = require("node:fs");
    const plan = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
    if (!plan || typeof plan !== "object" || (plan.mode !== "full" && plan.mode !== "reach-only") || !plan.packages || typeof plan.packages !== "object") {
      throw new Error("invalid gate-selection.json shape");
    }
    const pkgPlan = plan.packages[process.argv[4]];
    if (!pkgPlan || !Array.isArray(pkgPlan.excludedSlow)) {
      throw new Error(`missing packages.${process.argv[4]}.excludedSlow in gate-selection.json`);
    }
    const excluded = plan.mode === "reach-only" ? pkgPlan.excludedSlow : [];
    const quote = (s) => "\x27" + String(s).replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
    let out = process.argv[2];
    for (const item of excluded) {
      if (!item || typeof item.pkgRel !== "string" || !item.pkgRel) {
        throw new Error("invalid excludedSlow item in gate-selection.json");
      }
      out += " --exclude " + quote(item.pkgRel);
    }
    process.stdout.write(out);
GATE_JS
}

if [[ "${REACH_ONLY}" = "1" ]]; then
  SELECTOR_ARGS=(--worktree "${W}" --json-out "${D}/gate-selection.json")
  [[ -n "${BASE_REF}" ]] && SELECTOR_ARGS+=(--base "${BASE_REF}")
  [[ -n "${NIGHTLY_DIR}" ]] && SELECTOR_ARGS+=(--nightly-dir "${NIGHTLY_DIR}")
  node "${SCRIPT_DIR}/gate-selector.mjs" "${SELECTOR_ARGS[@]}" > "${D}/gate-selection.txt"
  rc_sel=$?
  cat "${D}/gate-selection.txt"
  if [[ "${rc_sel}" -ne 0 ]]; then
    echo "gate-selector: fallback: selector error (exit ${rc_sel}); running full suite" | tee -a "${D}/gate-selection.txt" >&2
  else
    next_daemon="${DAEMON_CMD}"
    next_cli="${CLI_CMD}"
    next_tui="${TUI_CMD}"
    parse_ok=1
    if [[ "${MERGE_GATE_DAEMON_CMD+set}" != "set" ]]; then
      if ! next_daemon="$(append_excluded_args "${DAEMON_CMD}" "${D}/gate-selection.json" daemon)"; then parse_ok=0; fi
    fi
    if [[ "${parse_ok}" = "1" ]] && [[ "${MERGE_GATE_CLI_CMD+set}" != "set" ]]; then
      if ! next_cli="$(append_excluded_args "${CLI_CMD}" "${D}/gate-selection.json" cli)"; then parse_ok=0; fi
    fi
    if [[ "${parse_ok}" = "1" ]] && [[ "${MERGE_GATE_TUI_CMD+set}" != "set" ]]; then
      if ! next_tui="$(append_excluded_args "${TUI_CMD}" "${D}/gate-selection.json" tui)"; then parse_ok=0; fi
    fi
    if [[ "${parse_ok}" = "1" ]]; then
      DAEMON_CMD="${next_daemon}"
      CLI_CMD="${next_cli}"
      TUI_CMD="${next_tui}"
    else
      echo "gate-selector: fallback: selector error (invalid gate-selection.json); running full suite" | tee -a "${D}/gate-selection.txt" >&2
    fi
  fi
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

cd "${W}" || exit 9
head_status before || printf 'HEAD before: unavailable'
load=$(load_str) || exit 9
printf '  load %s\n' "${load}"

# Setup stage 1: build (fail-fast)
run_scrubbed "${BUILD_CMD}" > "${D}/build.log" 2>&1
rc_build=$?
timestamp=$(date -u +%TZ)
load=$(load1)
echo "build exit=${rc_build}  ${timestamp}  load ${load}"
log_tail=$(tail -4 "${D}/build.log")
printf '%s\n' "${log_tail}" | cut -c1-220
if [[ "${rc_build}" -ne 0 ]]; then
  print_head_after
  exit "${rc_build}"
fi

# Setup stage 2: prime the hash-locked Python wheelhouse before offline checks.
run_scrubbed "${PYTHON_SETUP_CMD}" > "${D}/python-setup.log" 2>&1
rc_python_setup=$?
timestamp=$(date -u +%TZ)
load=$(load1)
echo "python-setup exit=${rc_python_setup}  ${timestamp}  load ${load}"
log_tail=$(tail -4 "${D}/python-setup.log")
printf '%s\n' "${log_tail}" | cut -c1-220
if [[ "${rc_python_setup}" -ne 0 ]]; then
  print_head_after
  exit "${rc_python_setup}"
fi

# Setup stage 3: lint (fail-fast; covers all package/test typechecks, ESLint, ShellCheck, and Python checks)
run_scrubbed "${LINT_CMD}" > "${D}/lint.log" 2>&1
rc_lint=$?
timestamp=$(date -u +%TZ)
load=$(load1)
echo "lint exit=${rc_lint}  ${timestamp}  load ${load}"
log_tail=$(tail -4 "${D}/lint.log")
printf '%s\n' "${log_tail}" | cut -c1-220
if [[ "${rc_lint}" -ne 0 ]]; then
  print_head_after
  exit "${rc_lint}"
fi

# Test stage 1: test-repo runs SERIALLY before daemon/CLI/TUI (build-testbed-cli-pack.test.mjs invokes
# build-package.sh and rewrites dist/).
( cd "${W}" || exit 9; run_scrubbed "${TEST_REPO_CMD}" ) > "${D}/test-repo.log" 2>&1
rc_repo=$?
timestamp=$(date -u +%TZ)
load=$(load1)
echo "test-repo exit=${rc_repo}  ${timestamp}  load ${load}"
log_tail=$(tail -4 "${D}/test-repo.log")
printf '%s\n' "${log_tail}" | cut -c1-220

# Test stage 2: suite-daemon (runs with full WORKERS budget; NEVER aborts remaining test suites on failure)
( cd "${W}/packages/daemon" || exit 9; run_scrubbed "${DAEMON_CMD}" ) > "${D}/suite-daemon.log" 2>&1
rc_daemon=$?
timestamp=$(date -u +%TZ)
load=$(load1)
echo "suite-daemon exit=${rc_daemon}  ${timestamp}  load ${load}"
grep -E '^ +(Test Files|Tests) ' "${D}/suite-daemon.log" || true
grep -E ' FAIL ' "${D}/suite-daemon.log" | sed 's/^ *//' | sort -u | cut -c1-220 | head -20 || true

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

echo "suite-cli exit=${rc_cli}  ${ts_cli}  load ${ld_cli}"
grep -E '^ +(Test Files|Tests) ' "${D}/suite-cli.log" || true
grep -E ' FAIL ' "${D}/suite-cli.log" | sed 's/^ *//' | sort -u | cut -c1-220 | head -20 || true

echo "suite-tui exit=${rc_tui}  ${ts_tui}  load ${ld_tui}"
grep -E '^ +(Test Files|Tests) ' "${D}/suite-tui.log" || true
grep -E ' FAIL ' "${D}/suite-tui.log" | sed 's/^ *//' | sort -u | cut -c1-220 | head -20 || true

# F3: compare the EXACT SET of distinct observed census file paths against the set on disk.
# Strip ANSI SGR sequences first so colored vitest output never hides a census file line,
# and sort both sets with LC_ALL=C so locale collation (e.g. en_US.UTF-8 ignoring `-`) never
# disagrees with JS UTF-16 code-point order (host-wiring vs hosts-registry).
observed_set="$(node -e '
  const fs = require("node:fs");
  const text = fs.readFileSync(process.argv[1], "utf8").replace(/\x1b\[[0-9;]*m/g, "");
  const matches = new Set();
  for (const line of text.split("\n")) {
    const m = /(?:✓|❯|×)\s+(test\/\S*census\S*\.test\.ts)\b/.exec(line);
    if (m) matches.add(m[1]);
  }
  for (const file of [...matches].sort()) console.log(file);
' "${D}/suite-daemon.log" 2>/dev/null | LC_ALL=C sort -u || true)"
disk_set="$(cd "${W}/packages/daemon" && command ls test/*census*.test.ts 2>/dev/null | LC_ALL=C sort -u || true)"
census_ran="$(printf '%s\n' "${observed_set}" | awk 'NF { n++ } END { print n + 0 }')"
census_disk="$(printf '%s\n' "${disk_set}" | awk 'NF { n++ } END { print n + 0 }')"
echo "census files in the daemon run: ${census_ran}  of ${census_disk} on disk"
rc_census=0
if [[ "${census_disk}" -eq 0 ]] || [[ "${observed_set}" != "${disk_set}" ]]; then
  echo "census check FAIL: observed distinct set (${census_ran}) does not match disk set (${census_disk})"
  rc_census=1
fi

print_head_after

if [[ "${rc_repo}" -ne 0 ]] || [[ "${rc_daemon}" -ne 0 ]] || [[ "${rc_cli}" -ne 0 ]] || [[ "${rc_tui}" -ne 0 ]] || [[ "${rc_census}" -ne 0 ]]; then
  exit 1
fi
exit 0
