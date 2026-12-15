#!/bin/sh
# workspaces-q0ygw.3.6 (EDG P3f Scenario 4): deterministic failing gate to trip loop_guards.max_hops.
# Uses only POSIX shell builtins so it runs cleanly under guarded_exec's empty env on macOS & Linux.
echo "max-hops-gate: FAIL" >&2
exit 1
