// workspaces-8rdb9: the stuck sweep orders its candidates without sorting them all in one turn of the loop.
import { describe, expect, it } from "vitest";
import { orderInTurns } from "../src/domain/queue/order-in-turns.js";
import { must } from "./helpers/must.js";

interface Row { readonly key: number; readonly place: number }
const PER_TURN = 200;
/** Rows in a mixed order with many equal keys, as a scan hands them over. */
const mixed = (count: number): Row[] => Array.from({ length: count }, (_, place) => ({ key: (place * 7919) % 97, place }));

/** Orders the rows and says, for each turn of the loop, how many rows were taken from the scan and how many comparisons were made. */
async function ordered(rows: readonly Row[], perTurn = PER_TURN) {
  const turns = [{ taken: 0, compared: 0 }];
  const turn = () => must(turns.at(-1));
  const nextTurn = (): Promise<void> => { turns.push({ taken: 0, compared: 0 }); return Promise.resolve(); };
  async function* scan(): AsyncGenerator<Row, void, undefined> {
    for (const [i, row] of rows.entries()) { if (i % perTurn === 0) await nextTurn(); turn().taken++; yield row; }
  }
  const result = await orderInTurns(scan(), (a, b) => { turn().compared++; return a.key - b.key; }, perTurn, { yieldToLoop: nextTurn });
  return { result, turns };
}

describe("orderInTurns", () => {
  it.each([0, 1, 199, 200, 201, 400, 1000, 1337])("orders %i rows as one stable sort does", async (count) => {
    const rows = mixed(count);
    expect((await ordered(rows)).result).toEqual([...rows].sort((a, b) => a.key - b.key));
  });

  it.each([1000, 5000])("does a bounded piece of work in each turn, also with %i rows", async (count) => {
    const { turns } = await ordered(mixed(count));
    // One sort of 200 rows compares 200 x log2(200) times at most, and a turn holds one sort, or 200 placed rows, and nothing beside it.
    expect(Math.max(...turns.map(({ compared }) => compared))).toBeLessThanOrEqual(PER_TURN * 8);
    const sorts = turns.filter(({ compared }) => compared > PER_TURN);
    expect(sorts.length).toBeLessThanOrEqual(Math.ceil(count / PER_TURN));
    expect(turns.filter(({ taken, compared }) => taken > 1 && compared > 0)).toEqual([]);
    // Positive control: the comparisons of the whole order were seen.
    expect(turns.reduce((sum, { compared }) => sum + compared, 0)).toBeGreaterThan(count);
  });

  it("places no more rows in a turn than asked for, whatever the number", async () => {
    const { turns } = await ordered(mixed(60), 5);
    expect(Math.max(...turns.map(({ compared }) => compared))).toBeLessThanOrEqual(10);
    expect(turns.length).toBeGreaterThan(60 / 5 * 2);
  });
});
