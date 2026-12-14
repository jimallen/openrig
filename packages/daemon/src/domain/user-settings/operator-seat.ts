// The operator seat a workspace names (workspaces-43k2.65 F428). The settings store hands `workspace.operator_seat_name` back as written
// (" op@kernel " from a file or the environment, "   " for a blank), so the rule that turns it into a seat lives here, once: the value
// trimmed, and a blank one is no seat. A settings read that fails (a malformed config.json) is not swallowed: each caller says what an
// unreadable setting means for it (the wake ladder's floor falls back to the row's sender, an access check fails closed).
import type { SettingsReader } from "./settings-store.js";

export function configuredOperatorSeat(settings: SettingsReader): string | null {
  const value = settings.resolveOne("workspace.operator_seat_name").value;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}
