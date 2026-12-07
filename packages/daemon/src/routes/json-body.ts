/** Read an optional JSON request body as Partial<T>, returning {} on missing/malformed JSON without cast escapes. */
export function jsonBody<T extends object>(c: { req: { json<U>(): Promise<U> } }): Promise<Partial<T>> {
  return c.req.json<Partial<T>>().catch((): Partial<T> => ({}));
}
