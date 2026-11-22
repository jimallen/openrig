// workspaces-pocg.2 (2a): shellQuote is a pure function and lives in the domain; the adapter path stays as a re-export, so the adapters and
// routes that import it from there are untouched. These rows pin the behaviour every one of the 14 former domain importers relied on.

import { describe, expect, it } from "vitest";
import { shellQuote } from "../src/domain/shell-quote.js";
import { shellQuote as viaAdapterPath } from "../src/adapters/shell-quote.js";

describe("shellQuote (domain)", () => {
  it("wraps a plain word in single quotes", () => {
    expect(shellQuote("hello")).toBe("'hello'");
    expect(shellQuote("")).toBe("''");
  });

  it("closes, escapes and reopens around an embedded single quote", () => {
    expect(shellQuote("it's")).toBe(`'it'"'"'s'`);
    expect(shellQuote("'")).toBe(`''"'"''`);
  });

  it("leaves everything else the shell would interpret inside the quotes, untouched", () => {
    const raw = "$(rm -rf /) `x` $HOME \\ \" ; | & > < * ? \n";
    expect(shellQuote(raw)).toBe(`'${raw}'`);
  });

  it("the adapter path is the same function, not a copy", () => {
    expect(viaAdapterPath).toBe(shellQuote);
  });
});
