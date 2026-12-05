// Public surface for declared rig/bundle configurations (openrig.bundle-configurations/v1),
// shared by the daemon bootstrap orchestrator and CLI commands.
export {
  CONFIGURATIONS_FILE,
  ConfigurationError,
  parseDeclaredConfigurations,
  authoredMappingFromYaml,
  checkDeclaredConfigurations,
  resolveConfiguration,
  listConfigurations,
  applyDeclaredConfigurationToYaml,
  type DeclaredSeatConfiguration,
  type DeclaredConfigurations,
  type DeclaredConfigurationChoice,
  type ChosenConfiguration,
} from "./domain/declared-configuration.js";
