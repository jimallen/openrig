type FetchInput = Parameters<typeof fetch>[0];

export function requestUrl(input: FetchInput): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

export function asFetch(
  fn: (input: FetchInput, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return Object.assign(fn, { preconnect: () => { /* noop */ } });
}
