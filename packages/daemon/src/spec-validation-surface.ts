export { RigSpecParseError, validateRigSpecImport } from "./domain/spec-validation-service.js";

export { validateAgentSpecFromYaml } from "./domain/spec-validation-service.js";
export { isSensitivePath } from "./domain/bundle/bundle-integrity.js";
export {
  DEFAULT_PREFIX_SOFT_BUDGET_TOKENS,
  type SeatPrefixFootprint,
  type SeatPrefixFootprintAdvisory,
} from "./domain/seat-prefix-footprint.js";
export {
  auditSpecPrefixFootprintsOffline,
  type OfflineSpecFootprintAuditResult,
} from "./adapters/offline-spec-footprint-audit.js";
