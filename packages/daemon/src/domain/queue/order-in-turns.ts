import type { LoopYield } from "../loop-yield.js";

/** The rows of a scan in order, for a daemon that must keep answering: a merge sort that sorts, or places, no more than `rowsPerTurn` rows in
 *  one turn of the loop, however many there are. Rows that compare equal keep the order of the scan. */
export async function orderInTurns<T extends object>(rows: AsyncIterable<T>, compare: (a: T, b: T) => number, rowsPerTurn: number, loopYield: LoopYield): Promise<readonly T[]> {
  let runs: (readonly T[])[] = [];
  let run: T[] = [];
  for await (const row of rows) {
    run.push(row);
    if (run.length < rowsPerTurn) continue;
    await loopYield.yieldToLoop();
    runs.push(run.sort(compare));
    run = [];
  }
  if (run.length > 0) {
    await loopYield.yieldToLoop();
    runs.push(run.sort(compare));
  }
  let placed = 0;
  const merge = async (left: readonly T[], right: readonly T[]): Promise<readonly T[]> => {
    const merged: T[] = [];
    let l = 0;
    let r = 0;
    for (;;) {
      const a = left[l];
      const b = right[r];
      if (a === undefined && b === undefined) return merged;
      if (placed % rowsPerTurn === 0) await loopYield.yieldToLoop();
      placed++;
      if (a !== undefined && (b === undefined || compare(a, b) <= 0)) {
        merged.push(a);
        l++;
      } else if (b !== undefined) {
        merged.push(b);
        r++;
      }
    }
  };
  while (runs.length > 1) {
    const longer: (readonly T[])[] = [];
    for (let i = 0; i < runs.length; i += 2) {
      const left = runs[i] ?? [];
      const right = runs[i + 1];
      longer.push(right === undefined ? left : await merge(left, right));
    }
    runs = longer;
  }
  return runs[0] ?? [];
}
