// workspaces-gy8r: the `seat_tasks.command` setting read as an argv. Pure: the settings constraint and the command adapter share this one reading,
// so `rig config set` refuses exactly what the adapter would refuse to run.

/** The configured argv, or why the setting is not one. "" (the default) is off: no command source. */
export type SeatTasksCommandSetting =
  | { readonly kind: "off" }
  | { readonly kind: "argv"; readonly argv: readonly string[] }
  | { readonly kind: "invalid"; readonly error: string };

/** A JSON array of strings, non-empty, the first an absolute path (no PATH lookup), none holding a NUL. "" is off. */
export function parseSeatTasksCommand(raw: unknown): SeatTasksCommandSetting {
  if (raw === undefined || raw === null || raw === "") return { kind: "off" };
  if (typeof raw !== "string") return { kind: "invalid", error: "seat_tasks.command must be a JSON array of strings" };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { kind: "invalid", error: 'seat_tasks.command must be a JSON array of strings, e.g. ["/usr/local/bin/seat-tasks"]' }; }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((a): a is string => typeof a === "string")) return { kind: "invalid", error: "seat_tasks.command must be a non-empty JSON array of strings" };
  const argv: string[] = parsed;
  if (argv.some((a) => a.includes("\0"))) return { kind: "invalid", error: "seat_tasks.command must not contain a NUL character" };
  const [executable] = argv;
  if (executable === undefined) return { kind: "invalid", error: "seat_tasks.command must be a non-empty JSON array of strings" };
  if (!executable.startsWith("/")) return { kind: "invalid", error: `seat_tasks.command's first element must be an absolute path, got ${JSON.stringify(executable)}` };
  return { kind: "argv", argv };
}
