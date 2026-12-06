/** Filesystem facts for review composition, proof reading and frozen media. Operations
 * propagate read, listing and realpath failures; existence checks return false. */
export interface ReviewFiles {
  readText(path: string): string;
  readBytes(path: string): Uint8Array;
  entries(path: string): string[];
  modifiedAt(path: string): string;
  exists(path: string): boolean;
  realPath(path: string): string;
  isDirectory?(path: string): boolean;
  isFile?(path: string): boolean;
  isSymbolicLink?(path: string): boolean;
}
