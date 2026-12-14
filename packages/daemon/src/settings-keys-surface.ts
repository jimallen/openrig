// workspaces-egy6.5: the NARROW `@openrig/daemon/settings-keys` public surface. The daemon owns the settings registry (which keys exist,
// the environment name and the file path of each); the CLI's `rig config` takes it from here instead of keeping a second list that drifts
// (two daemon keys, ui.terminal.max_live_terminals and retention.usage_samples_days, were refused by the CLI for that reason). Data only:
// the store, its file adapter and its validators stay inside the daemon.
export { SETTINGS_VALID_KEYS, ENV_MAP as SETTINGS_ENV_MAP, KEY_TO_PATH as SETTINGS_KEY_TO_PATH, settingEnvNames } from "./domain/user-settings/settings-store.js";
export type { SettingsValidKey } from "./domain/user-settings/settings-store.js";
