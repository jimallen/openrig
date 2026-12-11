/** Filesystem facts for review composition, proof reading and frozen media. Operations
 * propagate read, listing and realpath failures; existence checks return false. */
export interface ReviewFiles {
  readText(path: string): string;
  readBytes(path: string): Uint8Array;
  /** The file's text, or null when nothing is at the path. Any other failure throws. */
  readTextIfPresent(path: string): string | null;
  /** The file's bytes, or null when nothing is at the path. Any other failure throws. */
  readBytesIfPresent(path: string): Uint8Array | null;
  entries(path: string): string[];
  modifiedAt(path: string): string;
  exists(path: string): boolean;
  realPath(path: string): string;
  isDirectory?(path: string): boolean;
  isFile?(path: string): boolean;
  isSymbolicLink?(path: string): boolean;
}
