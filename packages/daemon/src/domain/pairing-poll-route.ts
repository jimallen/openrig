/** The only API read allowed before the requesting host has received a token. */
export function isPairingPollRoute(path: string): boolean {
  return /^\/api\/hosts\/pair-request\/[^/]+\/?$/.test(path);
}
