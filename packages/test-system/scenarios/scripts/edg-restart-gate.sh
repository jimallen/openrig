#!/bin/sh
# workspaces-q0ygw.3.6 (EDG P3f Scenario 3): record one execution line in ./.edg-restart-runs, then sleep.
# Runs cleanly under guarded_exec's empty env on both macOS (/bin/sleep) and Linux (/bin/sleep or /usr/bin/sleep).
echo "run" >> ./.edg-restart-runs
if [ -x /bin/sleep ]; then
  exec /bin/sleep 20
fi
exec /usr/bin/sleep 20
