/** Return an indexed fuzz token, refusing an invalid generator index. */
export function fuzzPiece(pieces: readonly string[], index: number): string {
  const piece = pieces[index];
  if (piece === undefined) throw new Error("fuzz token index out of bounds");
  return piece;
}
