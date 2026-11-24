// Sets one value on a hand-built Hono request context by key, with no cast: the activity-route fixtures (workspaces-pocg.9.3) mount a route on a bare
// app and hand it the same context keys createApp sets (server.ts), and a route reads its ports from the context.
export function setContextValue(c: { set(key: string, value: unknown): void }, key: string, value: unknown): void {
  c.set(key, value);
}
