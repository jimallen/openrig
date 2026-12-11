export const HOST_FIXTURE_ENV_KEYS = ["OPENRIG_HOME", "RIGGED_HOME", "OPENRIG_URL", "RIGGED_URL", "OPENRIG_HOST_SELECTED", "OPENRIG_HOST_NAME", "OPENRIG_PORT", "OPENRIG_HOST", "OPENRIG_DB", "RIGGED_PORT"] as const;
export type HostFixtureEnvKey = (typeof HOST_FIXTURE_ENV_KEYS)[number];

function clearHostKey(key: HostFixtureEnvKey): void {
  switch (key) {
    case "OPENRIG_HOME": delete process.env["OPENRIG_HOME"]; break;
    case "RIGGED_HOME": delete process.env["RIGGED_HOME"]; break;
    case "OPENRIG_URL": delete process.env["OPENRIG_URL"]; break;
    case "RIGGED_URL": delete process.env["RIGGED_URL"]; break;
    case "OPENRIG_HOST_SELECTED": delete process.env["OPENRIG_HOST_SELECTED"]; break;
    case "OPENRIG_HOST_NAME": delete process.env["OPENRIG_HOST_NAME"]; break;
    case "OPENRIG_PORT": delete process.env["OPENRIG_PORT"]; break;
    case "OPENRIG_HOST": delete process.env["OPENRIG_HOST"]; break;
    case "OPENRIG_DB": delete process.env["OPENRIG_DB"]; break;
    case "RIGGED_PORT": delete process.env["RIGGED_PORT"]; break;
  }
}

/** Clear a closed set of host selectors and restore precisely the values that were present. */
export function isolateHostFixtureEnv(keys: readonly HostFixtureEnvKey[]): () => void {
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) clearHostKey(key);
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) clearHostKey(key);
      else process.env[key] = value;
    }
  };
}
