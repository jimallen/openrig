// The NARROW `@openrig/daemon/os-resolved-path` public surface (workspaces-ijg2): the one resolver of a configured path to
// the location the operating system opens, for the CLI's judge-then-act sites (rig destroy and the other configured
// deletes). Imports only Node builtins (fs, path).
export {
  osResolvedPath,
  pathLocations,
  UnresolvablePathError,
  type PathLocations,
  type UnresolvableReason,
} from "./adapters/os-resolved-path.js";
