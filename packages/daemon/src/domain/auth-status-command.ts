/** Authentication evidence from a runtime adapter; reason codes never carry CLI output or credentials. */
export type AuthState =
  | { kind: "signed_in"; reason: "confirmed"; method?: string }
  | { kind: "signed_out"; reason: "reported_signed_out"; method?: string }
  | { kind: "unknown"; reason: "probe_failed" | "unrecognized_output"; method?: string };

/** Runtime auth and executable readiness as domain facts, independent of CLI text and commands. */
export interface AuthProbe {
  claude(): Promise<AuthState>;
  codex(): Promise<AuthState>;
  codexExecutableAvailable(): Promise<boolean>;
}
