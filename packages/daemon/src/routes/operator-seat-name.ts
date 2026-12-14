import { configuredOperatorSeat, type SettingsStore } from "../domain/user-settings/ports.js";

/** The seat `workspace.operator_seat_name` names, or null when none is set. */
export function operatorSeatName(c: { get: (key: "settingsStore") => SettingsStore | undefined }): string | null {
  const store = c.get("settingsStore");
  return store ? configuredOperatorSeat(store) : null;
}

