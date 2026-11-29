import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { AnalyticsRow } from "../logic";
import { TrendByUser } from "./trend-by-user";

const users = [
  { id: 1, name: "Alex" },
  { id: 2, name: "Sam" },
  { id: 3, name: "Jordan" },
];

function rows(periods: number, userCount: number): AnalyticsRow[] {
  const out: AnalyticsRow[] = [];
  for (let p = 0; p < periods; p += 1) {
    for (const u of users.slice(0, userCount)) {
      out.push({ period: `2026-W${String(p + 1).padStart(2, "0")}`, user: u.id, total_minor: 1000 + p, txn_count: 1 } as AnalyticsRow);
    }
  }
  return out;
}

describe("TrendByUser density", () => {
  it("draws lines, and says so, for many periods x three users even when bars were chosen", () => {
    render(<TrendByUser rows={rows(30, 3)} users={users} currency="USD" kind="bar" />);
    expect(screen.getByTestId("trend-by-user-line")).toBeInTheDocument();
    expect(screen.getByTestId("trend-dense-note")).toHaveTextContent("30 periods for 3 users");
  });
  it("keeps grouped bars for a short series or two users", () => {
    const { unmount } = render(<TrendByUser rows={rows(6, 3)} users={users} currency="USD" kind="bar" />);
    expect(screen.getByTestId("trend-by-user-bars")).toBeInTheDocument();
    unmount();
    render(<TrendByUser rows={rows(30, 2)} users={users.slice(0, 2)} currency="USD" kind="bar" />);
    expect(screen.getByTestId("trend-by-user-bars")).toBeInTheDocument();
    expect(screen.queryByTestId("trend-dense-note")).toBeNull();
  });
});
