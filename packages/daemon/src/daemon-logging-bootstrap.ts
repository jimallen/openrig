import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { monitorDaemonUncaughtExceptions, timestampDaemonOutput } from "./adapters/daemon-log-timestamps.js";
import { systemClock } from "./adapters/system-clock.js";

// Only the daemon executable owns its process streams. Importers such as tests must retain theirs.
function isDaemonEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const here = path.dirname(fileURLToPath(import.meta.url));
  try {
    const actual = realpathSync(entry);
    return [".js", ".ts"].some((ext) => {
      try { return realpathSync(path.join(here, `index${ext}`)) === actual; } catch { return false; }
    });
  } catch { return false; }
}

if (isDaemonEntry()) {
  const finishLine = timestampDaemonOutput(process.stdout, process.stderr, systemClock);
  monitorDaemonUncaughtExceptions(finishLine);
}
