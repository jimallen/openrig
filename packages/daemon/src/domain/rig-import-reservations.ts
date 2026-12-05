/** Synchronous admission for overlapping imports of the same rig name. */
export interface RigImportReservations {
  tryReserve(name: string): boolean;
  release(name: string): void;
}
