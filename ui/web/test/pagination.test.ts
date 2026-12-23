import { describe, expect, it } from "vitest";
import { paginate } from "../src/utils/pagination";

describe("paginate", () => {
  const items = Array.from({ length: 25 }, (_, i) => i + 1);

  it("slices pages and reports totals", () => {
    expect(paginate(items, 1, 10)).toEqual({ items: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], page: 1, totalPages: 3, total: 25 });
    expect(paginate(items, 3, 10)).toEqual({ items: [21, 22, 23, 24, 25], page: 3, totalPages: 3, total: 25 });
  });

  it("clamps out-of-range pages and handles empty lists", () => {
    expect(paginate(items, 9, 10).page).toBe(3);
    expect(paginate(items, 0, 10).page).toBe(1);
    expect(paginate([], 2, 10)).toEqual({ items: [], page: 1, totalPages: 1, total: 0 });
  });
});
