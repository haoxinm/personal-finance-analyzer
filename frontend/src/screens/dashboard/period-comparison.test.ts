import { describe, expect, it } from "vitest";

import {
  computePeriodComparison,
  describeComparison,
  formatRange,
  shiftMonths,
} from "./period-comparison";

const TODAY = "2026-11-29";

function cmp(from: string | null, to: string | null, baseline: "previous" | "last-year" = "previous", today = TODAY) {
  return computePeriodComparison({ from, to }, today, baseline);
}

describe("shiftMonths", () => {
  it("clamps to the target month's length", () => {
    expect(shiftMonths("2026-03-31", -1)).toBe("2026-02-28");
    expect(shiftMonths("2028-03-31", -1)).toBe("2028-02-29");
    expect(shiftMonths("2028-02-29", -12)).toBe("2027-02-28");
    expect(shiftMonths("2026-01-15", -1)).toBe("2025-12-15");
    expect(shiftMonths("2026-12-31", 2)).toBe("2027-02-28");
  });
});

describe("computePeriodComparison, previous period", () => {
  it("compares the last 7 days with the 7 days before", () => {
    const c = cmp("2026-11-22", "2026-11-28");
    expect(c.kind).toBe("days");
    expect(c.previous).toEqual({ from: "2026-11-15", to: "2026-11-21" });
  });

  it("compares a custom N-day range with the preceding N days, across a leap day", () => {
    const c = cmp("2028-03-02", "2028-03-11");
    expect(c.previous).toEqual({ from: "2028-02-21", to: "2028-03-01" });
    expect(cmp("2027-03-02", "2027-03-11").previous).toEqual({ from: "2027-02-20", to: "2027-03-01" });
  });

  it("compares month to date with the same days of the previous month", () => {
    const c = cmp("2026-11-01", "2026-11-29");
    expect(c.kind).toBe("month-to-date");
    expect(c.previous).toEqual({ from: "2026-10-01", to: "2026-10-29" });
  });

  it("caps month to date at the previous month's end (Mar 31 vs February)", () => {
    expect(cmp("2026-03-01", "2026-03-31").previous).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(cmp("2026-03-01", "2026-03-30", "previous").previous.to).toBe("2026-02-28");
    expect(cmp("2028-03-01", "2028-03-31").previous).toEqual({ from: "2028-02-01", to: "2028-02-29" });
  });

  it("compares a complete month with the complete previous month", () => {
    const c = cmp("2026-02-01", "2026-02-28");
    expect(c.kind).toBe("month");
    expect(c.previous).toEqual({ from: "2026-01-01", to: "2026-01-31" });
    expect(cmp("2026-01-01", "2026-01-31").previous).toEqual({ from: "2025-12-01", to: "2025-12-31" });
    expect(cmp("2026-05-01", "2026-05-31").previous).toEqual({ from: "2026-04-01", to: "2026-04-30" });
  });

  it("compares a full quarter and a quarter to date with the previous quarter", () => {
    const full = cmp("2026-04-01", "2026-06-30");
    expect(full.kind).toBe("quarter");
    expect(full.previous).toEqual({ from: "2026-01-01", to: "2026-03-31" });
    const partial = cmp("2026-07-01", "2026-08-15");
    expect(partial.kind).toBe("quarter-to-date");
    expect(partial.previous).toEqual({ from: "2026-04-01", to: "2026-05-16" });
  });

  it("compares a year with the previous year, like for like when partial", () => {
    expect(cmp("2026-01-01", "2026-12-31").previous).toEqual({ from: "2025-01-01", to: "2025-12-31" });
    const ytd = cmp("2026-01-01", "2026-11-29");
    expect(ytd.kind).toBe("year-to-date");
    expect(ytd.previous).toEqual({ from: "2025-01-01", to: "2025-11-29" });
    expect(cmp("2028-01-01", "2028-03-31").previous).toEqual({ from: "2027-10-01", to: "2027-12-31" });
  });

  it("treats a range not aligned to a calendar unit as N days", () => {
    expect(cmp("2026-02-15", "2026-03-14").kind).toBe("days");
    expect(cmp("2026-02-15", "2026-03-14").previous).toEqual({ from: "2026-01-18", to: "2026-02-14" });
  });

  it("falls back to month to date for open ranges and fills an open end with today", () => {
    expect(cmp(null, null).current).toEqual({ from: "2026-11-01", to: "2026-11-29" });
    expect(cmp("2026-11-20", null).current).toEqual({ from: "2026-11-20", to: "2026-11-29" });
  });

  it("swaps a reversed range", () => {
    expect(cmp("2026-11-28", "2026-11-22").current).toEqual({ from: "2026-11-22", to: "2026-11-28" });
  });
});

describe("computePeriodComparison, same period last year", () => {
  it("shifts both ends back a year", () => {
    expect(cmp("2026-11-22", "2026-11-28", "last-year").previous).toEqual({
      from: "2025-11-22",
      to: "2025-11-28",
    });
  });

  it("maps Feb 29 to Feb 28 and keeps a complete month complete", () => {
    expect(cmp("2028-02-01", "2028-02-29", "last-year").previous).toEqual({
      from: "2027-02-01",
      to: "2027-02-28",
    });
    expect(cmp("2027-02-01", "2027-02-28", "last-year").previous).toEqual({
      from: "2026-02-01",
      to: "2026-02-28",
    });
    expect(cmp("2028-02-20", "2028-02-29", "last-year").previous.to).toBe("2027-02-28");
  });
});

describe("formatting", () => {
  it("formats ranges compactly", () => {
    expect(formatRange({ from: "2026-11-22", to: "2026-11-28" }, TODAY)).toBe("Nov 22–28");
    expect(formatRange({ from: "2026-10-30", to: "2026-11-05" }, TODAY)).toBe("Oct 30 – Nov 5");
    expect(formatRange({ from: "2026-11-22", to: "2026-11-22" }, TODAY)).toBe("Nov 22");
    expect(formatRange({ from: "2025-11-22", to: "2025-11-28" }, TODAY)).toBe("Nov 22–28, 2025");
    expect(formatRange({ from: "2025-12-28", to: "2026-01-03" }, TODAY)).toBe("Dec 28, 2025 – Jan 3, 2026");
  });

  it("states the exact ranges in the subtitle", () => {
    expect(describeComparison(cmp("2026-11-22", "2026-11-28"), TODAY)).toBe("Nov 22–28 vs Nov 15–21");
  });

  it("explains like-for-like and last-year choices", () => {
    expect(describeComparison(cmp("2026-11-01", "2026-11-29"), TODAY)).toBe(
      "Nov 1–29 vs Oct 1–29 (month to date vs the same days of the previous month)",
    );
    expect(describeComparison(cmp("2026-11-22", "2026-11-28", "last-year"), TODAY)).toBe(
      "Nov 22–28 vs Nov 22–28, 2025 (same period last year)",
    );
  });
});
