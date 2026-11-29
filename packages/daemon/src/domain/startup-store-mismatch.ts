/** A restore composition must not combine startup facts from another store. */
export class StartupStoreMismatchError extends Error {
  constructor(component: string, port: "startupRecords" | "rigNames") {
    super(`${component}: ${port} must share the same db handle`);
    this.name = "StartupStoreMismatchError";
  }
}
