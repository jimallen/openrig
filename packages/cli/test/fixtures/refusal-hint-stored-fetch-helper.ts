// A single module boundary after injection.
export function wrap(injected: typeof fetch): typeof fetch {
  return (input, init) => injected(input, init);
}
