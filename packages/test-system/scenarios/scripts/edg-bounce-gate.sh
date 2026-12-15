#!/bin/sh
# workspaces-q0ygw.3.6 (EDG P3f Scenario 1): fail once, then succeed on attempt 2.
# Uses only POSIX shell builtins so it runs cleanly under guarded_exec's empty env on macOS & Linux.
if [ -f ./.edg-bounce-failed-once ]; then
  echo "bounce-gate: attempt 2 PASS"
  exit 0
fi
echo "1" > ./.edg-bounce-failed-once
echo "bounce-gate: attempt 1 FAIL" >&2
exit 1
