// Test-only ambient typing (OF-126/OF-127 review): Fetch/WebSocket type names the tests use that Node's types
// do not declare globally (DOM-only names). Not part of the daemon build: tsconfig.json excludes test/.
export {};

declare global {
  type RequestInfo = string | URL | Request;
  type HeadersInit = ConstructorParameters<typeof Headers>[0];
  type CloseEvent = import("undici-types").CloseEvent;
}
