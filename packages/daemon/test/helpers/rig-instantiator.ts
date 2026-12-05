import { composeRigInstantiator } from "../../src/adapters/sqlite-running-name-composition.js";

/** Use the production composition for a test's SQLite-backed rig instantiator. */
export function rigInstantiatorOverSqlite(deps: Parameters<typeof composeRigInstantiator>[0]) {
  return composeRigInstantiator(deps);
}
