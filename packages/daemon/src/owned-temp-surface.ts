// The NARROW `@openrig/daemon/owned-temp` public surface (workspaces-42t): the one maker and remover of a temporary directory the
// caller made, for the CLI's own temporary directories. Imports only Node builtins (fs, path).
export { makeOwnedTemp, removeOwnedTemp, type OwnedTempRemoval } from "./adapters/owned-temp.js";
