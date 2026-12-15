// workspaces-pocg.37 (F620): Pure Pi provider environment-variable mapping and model provider parser.
// Zero I/O, zero process.env reads — shared by domain credential classification and the Pi runner protocol adapter.

// Deny-by-default: only baseline vars, managed identity/instance locators and
// the DECLARED provider's key cross into Pi. Extending this map is a reviewed change,
// never a convenience edit. Custom/local providers configure keys via the
// seat's managed models.json instead (their vars are not ambient-forwarded).
export const PI_PROVIDER_ENV_VARS: Record<string, string> = {
  // Forward only the API key for the model's declared provider.
  "openrouter": "OPENROUTER_API_KEY",
  "zai": "ZAI_API_KEY",
  "kimi-coding": "KIMI_API_KEY",
  "minimax": "MINIMAX_API_KEY",
};

/** Model declaration: Pi accepts `--model provider/id`. The provider segment
 *  (before the first "/") selects the env passthrough var, if any. */
export function providerFromModel(model: string | undefined): string | null {
  const trimmed = model?.trim() ?? "";
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return null;
  return trimmed.slice(0, slash);
}
