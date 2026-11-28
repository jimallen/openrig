import type { SettingsStore } from "../domain/user-settings/settings-store.js";

/** The seat `workspace.operator_seat_name` names, or null when none is set. */
export function operatorSeatName(c: { get: (key: never) => unknown }): string | null {
  const value = (c.get("settingsStore" as never) as SettingsStore | undefined)?.resolveOne("workspace.operator_seat_name").value;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

