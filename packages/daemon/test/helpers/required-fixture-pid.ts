/** A fixture cannot identify or clean up a child without the PID it was given. */
export function requiredFixturePid(pid: number | undefined, failure: string): number {
  if (pid === undefined) throw new Error(failure);
  return pid;
}
