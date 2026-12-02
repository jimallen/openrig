import { describe, it, expect } from "vitest";
import { ALL_MIGRATIONS, RESERVED_MIGRATION_NAMES } from "../src/db/all-migrations.js";
import { adapterFreshStart, adapterStartupContent } from "../src/domain/runtime-adapter.js";

describe("migration reservations", () => {
  it("reserves 115 and 116 for the pda runtime under fixed names", () => {
    expect(RESERVED_MIGRATION_NAMES).toMatchObject({ "115": "115_node_pda_binding.sql", "116": "116_pda_usage_entries.sql" });
  });
  it("every registered migration with a reserved number carries exactly the reserved name", () => {
    const numbered = ALL_MIGRATIONS.map((m) => m.name).filter((n) => /^\d{3}_/.test(n));
    expect(numbered.length).toBe(ALL_MIGRATIONS.length); // positive control: the filter saw every migration
    for (const name of numbered) {
      const reserved = RESERVED_MIGRATION_NAMES[name.slice(0, 3)];
      if (reserved !== undefined) expect(name).toBe(reserved);
    }
  });
});

describe("adapter contract fields read as today's behaviour when absent", () => {
  it("freshStart: absent is supported; only an explicit unsupported refuses", () => {
    expect(adapterFreshStart({})).toBe("supported");
    expect(adapterFreshStart(null)).toBe("supported");
    expect(adapterFreshStart({ freshStart: "supported" })).toBe("supported");
    expect(adapterFreshStart({ freshStart: "unsupported" })).toBe("unsupported");
  });
  it("startupContent: absent delivers; only an explicit withhold withholds", () => {
    expect(adapterStartupContent({})).toBe("deliver");
    expect(adapterStartupContent(undefined)).toBe("deliver");
    expect(adapterStartupContent({ startupContent: "withhold" })).toBe("withhold");
  });
});
