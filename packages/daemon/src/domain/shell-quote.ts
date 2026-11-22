/**
 * Shell-quote a string using single quotes (POSIX-safe).
 *
 * A pure function of its argument: it touches no process, file or terminal, so it is domain code and not a port. (It sat in
 * src/adapters/shell-quote.ts, which made 14 domain files import an adapter for a string function; workspaces-pocg.2.)
 */
export function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\"'\"'") + "'";
}
