import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BOOT_ID_FILE, launchRecordCommand, type SeatLaunchRecorder } from "../../src/adapters/codex-launch-records.js";

export const RECORD_BOOT = "boot-1";
export const RECORD_START = "777";

/** The record words over a made-up process table in `proc`, so no test reads the one of the host. The shell that runs them first writes its own line there. */
export function recorderOverFakeProc(proc: string, fileOf: (sessionName: string) => string): SeatLaunchRecorder {
  const boot = join(proc, BOOT_ID_FILE);
  mkdirSync(dirname(boot), { recursive: true });
  writeFileSync(boot, RECORD_BOOT + "\n");
  const zeros = Array.from({ length: 17 }, () => "0").join(" ");
  return {
    command: (sessionName) => [
      `mkdir -p '${proc}'/$$`,
      `printf '%s (sh) S 1 ${zeros} ${RECORD_START} 0\\n' "$$" >'${proc}'/$$/stat`,
      launchRecordCommand(fileOf(sessionName), proc),
    ].join("\n"),
  };
}
