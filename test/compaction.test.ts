import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_BUDGET_BYTES,
  DEFAULT_MIN_BUDGET_BYTES,
  clampBudget,
  compactList,
  compactText,
  measureBytes,
} from "../src/index.js";

describe("compaction", () => {
  it("measures UTF-8 bytes and clamps budgets within bounds", () => {
    expect(measureBytes("abc")).toBe(3);
    expect(measureBytes("🚀")).toBe(4);
    expect(measureBytes({ a: 1 })).toBe(7);

    expect(clampBudget(500)).toBe(DEFAULT_MIN_BUDGET_BYTES);
    expect(clampBudget(Number.NaN)).toBe(DEFAULT_MIN_BUDGET_BYTES);
    expect(clampBudget(1_000_000)).toBe(DEFAULT_MAX_BUDGET_BYTES);
    expect(clampBudget(4096.9)).toBe(4096);
    expect(clampBudget(200, { minBytes: 100, maxBytes: 300 })).toBe(200);
  });

  it("compacts lists to byte budget and supports cursor pagination", () => {
    const items = [
      { id: 1, name: "alpha" },
      { id: 2, name: "beta" },
      { id: 3, name: "gamma" },
    ];

    const full = compactList(items, { budgetBytes: 500 });
    expect(full.truncated).toBe(false);
    expect(full.returnedCount).toBe(3);
    expect(full.nextCursor).toBeUndefined();

    const firstPage = compactList(items, { budgetBytes: 55 });
    expect(firstPage.truncated).toBe(true);
    expect(firstPage.returnedCount).toBe(2);
    expect(firstPage.nextCursor).toBe(2);

    const secondPage = compactList(items, { budgetBytes: 55, cursor: firstPage.nextCursor ?? 0 });
    expect(secondPage.truncated).toBe(false);
    expect(secondPage.items).toEqual([{ id: 3, name: "gamma" }]);
  });

  it("compacts text with UTF-8 byte safety and ellipsis handling", () => {
    const fits = compactText("hello", 10);
    expect(fits.truncated).toBe(false);
    expect(fits.text).toBe("hello");

    const trimmed = compactText("abcdefghij", 7);
    expect(trimmed.truncated).toBe(true);
    expect(trimmed.text).toBe("abcd...");
    expect(trimmed.byteSize).toBeLessThanOrEqual(7);

    const tiny = compactText("abcdef", 2);
    expect(tiny.truncated).toBe(true);
    expect(tiny.text).toBe("..");
  });
});
