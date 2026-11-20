/** Absolute local presentation only. Source strings and ordering stay with the caller. */

/** workspaces-9z6: the zone an unset (or invalid) ui.timezone means, the host's own (TZ, else the system zone), read afresh on every
 *  call; UTC when the host names none Intl can use. It was a fixed America/Los_Angeles, nine hours off on a Berlin host. */
export function hostTimeZone(): string {
  let zone: unknown;
  try { zone = new Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { zone = undefined; }
  return validTimeZone(zone) ? zone : "UTC";
}

export function validTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value || /^[+-]/.test(value)) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: value }); return true; } catch { return false; }
}

export function displayTime(value: unknown, timeZone = hostTimeZone()): string {
  if (typeof value !== "string") return "time unknown";
  // SQLite datetime('now') is UTC. Zone-less ISO timestamps are ambiguous, not local time.
  const stamp = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)
    ? value.replace(" ", "T") + "Z" : value;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(stamp)) return "time unknown";
  const calendarDay = new Date(stamp.slice(0, 10) + "T00:00:00Z");
  if (!Number.isFinite(calendarDay.getTime()) || calendarDay.toISOString().slice(0, 10) !== stamp.slice(0, 10)
    || Number(stamp.slice(11, 13)) > 23) return "time unknown";
  const date = new Date(stamp);
  if (!Number.isFinite(date.getTime())) return "time unknown";
  const zone = validTimeZone(timeZone) ? timeZone : hostTimeZone();
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "short",
  }).formatToParts(date);
  const p = (name: string) => parts.find((part) => part.type === name)?.value ?? "?";
  return `${p("year")}-${p("month")}-${p("day")} ${p("hour")}:${p("minute")}:${p("second")} ${p("timeZoneName")}${zone !== timeZone ? " (timezone fallback)" : ""}`;
}

/** workspaces-9z6: a served time in the one local form, or the served value as it came when it is not a time (never "time unknown" in
 *  place of what the daemon said). */
export function localTime(value: string, timeZone: string): string {
  const shown = displayTime(value, timeZone);
  return shown === "time unknown" ? value : shown;
}

/**
 * workspaces-9z6: the compact form of the daemon's posture line (seat-posture.ts formatPostureTime, "16:05Z" or "03-04 16:05Z"), in
 * `timeZone`: "08:05 PST" on the clock's own local day, else "03-04 08:05 PST"; with no clock (0) the date is always given. Minute
 * precision, as the daemon's. Null when the value is not a time.
 */
export function localClock(value: unknown, timeZone: string, nowMs = 0): string | null {
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) return null;
  const zone = validTimeZone(timeZone) ? timeZone : hostTimeZone();
  const parts = (at: number) => {
    const all = new Intl.DateTimeFormat("en-US", { timeZone: zone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" })
      .formatToParts(new Date(at));
    const p = (name: string) => all.find((part) => part.type === name)?.value ?? "?";
    return { day: `${p("month")}-${p("day")}`, time: `${p("hour")}:${p("minute")} ${p("timeZoneName")}` };
  };
  const at = parts(ms);
  return nowMs > 0 && at.day === parts(nowMs).day && Math.abs(nowMs - ms) < 86_400_000 ? at.time : `${at.day} ${at.time}`;
}

/** The daemon's UTC token for an instant, in its two forms (formatPostureTime): with its date, and alone. */
function postureTokens(value: string): [string, string] | null {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const iso = new Date(ms).toISOString();
  return [`${iso.slice(5, 10)} ${iso.slice(11, 16)}Z`, `${iso.slice(11, 16)}Z`];
}

/**
 * workspaces-9z6: the daemon's posture line, verbatim except its times: each UTC token the daemon wrote for one of the posture's own
 * instants (`instants`: its `at` and its tool's start) is shown in `timeZone` (localClock). A token for any other instant stays as served.
 */
export function localPostureLine(line: string, instants: ReadonlyArray<string | null | undefined>, timeZone: string, nowMs = 0): string {
  let out = line;
  for (const instant of instants) {
    const tokens = instant ? postureTokens(instant) : null;
    const local = instant ? localClock(instant, timeZone, nowMs) : null;
    if (!tokens || !local) continue;
    const [dated, alone] = tokens;
    out = out.split(dated).join(local);
    // alone ("16:05Z") is digits, a colon and Z: nothing in it is special to a pattern
    out = out.replace(new RegExp(`(?<![\\d:-])${alone}(?!\\d)`, "g"), local);
  }
  return out;
}

export function resolveTimeZone(setting: unknown, readWarning = false): { timeZone: string; warning: string | null } {
  const timeZone = validTimeZone(setting) ? setting : hostTimeZone();
  return { timeZone, warning: validTimeZone(setting) && !readWarning ? null
    : `ui.timezone unavailable or invalid; using ${timeZone}. Run timezone for correction.` };
}
