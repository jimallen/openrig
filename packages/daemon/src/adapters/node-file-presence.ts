/** Anti-corruption at the filesystem edge: node reports "nothing is at this path" as an ENOENT error; the domain ports say
 *  it as null. Only ENOENT means absent. Every other failure, including an errno this edge does not know and an error
 *  with no code at all, is rethrown so the domain refuses rather than reading a fault as an absent file. */
export function presentOrNull<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
