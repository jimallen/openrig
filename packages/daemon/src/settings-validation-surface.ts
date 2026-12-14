// workspaces-un1t: the NARROW `@openrig/daemon/settings-validation` public surface. The daemon owns what each setting's default is and which values a key
// accepts; `rig config` takes both from here instead of keeping per-key tables and validators that drift (the CLI's defaults left workflow.exception_routing
// undefined where the daemon resolves ""). Pure functions over the registry; the store, its file adapter and the writers stay inside the daemon.
export {
  getDefaultValue as settingsDefaultValue,
  coerceAndValidate as coerceAndValidateSetting,
  validateTypedFileValue as validateTypedSettingFileValue,
  WORKSPACE_DERIVED_KEYS as WORKSPACE_DERIVED_SETTING_KEYS,
  deriveLegacyWorkspaceDefault,
} from "./domain/user-settings/settings-store.js";
