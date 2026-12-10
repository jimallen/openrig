/** A seat's actor is its canonical session name unless the caller explicitly configures that runtime's launch environment. */
export function seatBeadsActor(
  session: string,
  runtime: string | null | undefined,
  runtimeEnv: Readonly<Record<string, Readonly<Record<string, string | undefined>>>>,
): string {
  return (runtime ? runtimeEnv[runtime]?.["BEADS_ACTOR"] : undefined) ?? session;
}
