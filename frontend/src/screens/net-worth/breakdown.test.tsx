import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Breakdown, NetWorthHeadline } from "./breakdown";
import { SNAPSHOT, SUMMARY, USERS } from "./test-utils";

describe("NetWorthHeadline", () => {
  it("shows net worth and an up change in words", () => {
    render(<NetWorthHeadline snapshot={SNAPSHOT} currency="USD" />);
    expect(screen.getByTestId("net-worth-total")).toHaveTextContent("$15,700.00");
    expect(screen.getByTestId("net-worth-change")).toHaveTextContent("Up $200.00 vs Feb 2025");
    expect(screen.getByText("Net worth excl. retirement").parentElement).toHaveTextContent("$8,200.00");
    expect(screen.getByTestId("retirement-total")).toHaveTextContent("$7,500.00");
  });

  it("orders the headline metrics and compares each with the previous entered period", () => {
    render(<NetWorthHeadline snapshot={SNAPSHOT} previous={SUMMARY.series[0]} currency="USD" />);
    const headline = screen.getByTestId("net-worth-headline");
    const cards = Array.from(headline.children);
    expect(cards.map((card) => card.querySelector("p")?.textContent)).toEqual([
      "Net worth excl. retirement", "Net worth incl. retirement · Mar 2025",
      "Assets excl. retirement", "Assets incl. retirement", "Retirement total", "Credit card owed",
    ]);
    expect(cards[0]).toHaveTextContent("Up $400.00 vs Feb 2025");
    expect(cards[1]).toHaveTextContent("Up $200.00 vs Feb 2025");
    expect(cards[2]).toHaveTextContent("Up $300.00 vs Feb 2025");
    expect(cards[3]).toHaveTextContent("Up $800.00 vs Feb 2025");
    expect(cards[4]).toHaveTextContent("Up $500.00 vs Feb 2025");
    expect(cards[5]).toHaveTextContent("Down $100.00 vs Feb 2025");
  });

  it("renders a negative net worth with a minus sign and a down change", () => {
    render(
      <NetWorthHeadline
        snapshot={{ ...SNAPSHOT, net_worth_minor: -5000, change_minor: -1000 }}
        currency="USD"
      />,
    );
    expect(screen.getByTestId("net-worth-total")).toHaveTextContent("-$50.00");
    expect(screen.getByTestId("net-worth-change")).toHaveTextContent("Down $10.00 vs Feb 2025");
  });

  it("explains when there is nothing to compare with", () => {
    render(
      <NetWorthHeadline
        snapshot={{ ...SNAPSHOT, previous_period: null, change_minor: null }}
        currency="USD"
      />,
    );
    expect(screen.getByTestId("net-worth-change")).toHaveTextContent("No earlier period");
  });
});

describe("Breakdown", () => {
  it("lists categories, accounts, totals and the carried note", () => {
    render(<Breakdown snapshot={SNAPSHOT} users={USERS} currency="USD" />);
    const card = within(screen.getByTestId("category-credit_card"));
    expect(card.getByText("-$300.00")).toBeInTheDocument();
    expect(screen.getByText("Chase checking")).toBeInTheDocument();
    expect(screen.getByText(/carried from Feb 2025/)).toBeInTheDocument();
    expect(screen.getByTestId("breakdown-net-worth")).toHaveTextContent("$15,700.00");
    expect(within(screen.getByTestId("category-retirement")).getByText("47%")).toBeInTheDocument();
  });

  it("shows separate retirement accounts and inclusive and exclusive retirement totals", () => {
    render(
      <Breakdown
        snapshot={{
          ...SNAPSHOT,
          accounts: [
            ...SNAPSHOT.accounts.filter((account) => account.category !== "retirement"),
            { user_id: 1, category: "retirement", account_name: "Work 401(k)", balance_minor: 300000, signed_minor: 300000, as_of: "2025-03", carried: false, stale: false, months_old: 0 },
            { user_id: 1, category: "retirement", account_name: "Roth IRA", balance_minor: 450000, signed_minor: 450000, as_of: "2025-03", carried: false, stale: false, months_old: 0 },
          ],
        }}
        users={USERS}
        currency="USD"
      />,
    );
    expect(screen.getByText("Work 401(k)")).toBeInTheDocument();
    expect(screen.getByText("Roth IRA")).toBeInTheDocument();
    expect(screen.getByText("Assets incl. retirement")).toBeInTheDocument();
    expect(screen.getByText("Assets excl. retirement")).toBeInTheDocument();
    expect(screen.getByText("Net worth excl. retirement")).toBeInTheDocument();
    expect(screen.getByTestId("breakdown-net-worth")).toHaveTextContent("$15,700.00");
  });

  it("adds owner names when accounts belong to several users", () => {
    render(
      <Breakdown
        snapshot={{
          ...SNAPSHOT,
          accounts: [
            ...SNAPSHOT.accounts,
            { user_id: 2, category: "checking", account_name: "Wells", balance_minor: 1, signed_minor: 1, as_of: "2025-03", carried: false, stale: false, months_old: 0 },
          ],
        }}
        users={USERS}
        currency="USD"
      />,
    );
    expect(screen.getByText("Wells (Sam)")).toBeInTheDocument();
  });

  it("marks stale accounts with their age and says how to retire a closed one", () => {
    const stale = { user_id: 1, category: "savings" as const, account_name: "Old savings", balance_minor: 5000, signed_minor: 5000, as_of: "2024-11", carried: true, stale: true, months_old: 12 };
    render(<Breakdown snapshot={{ ...SNAPSHOT, accounts: [...SNAPSHOT.accounts, stale] }} users={USERS} currency="USD" />);
    expect(screen.getByTestId("stale-Old savings")).toHaveTextContent("Stale: last updated Nov 2024 (12 months ago)");
    expect(screen.getByTestId("stale-hint")).toHaveTextContent(/add a balance of 0/);
    expect(screen.queryByText(/carried from Nov 2024/)).not.toBeInTheDocument();
  });

  it("shows no stale marker or hint when nothing is stale", () => {
    render(<Breakdown snapshot={SNAPSHOT} users={USERS} currency="USD" />);
    expect(screen.queryByTestId("stale-hint")).not.toBeInTheDocument();
  });

  it("does not count or warn for a stale closed account with a zero balance", () => {
    const closed = {
      user_id: 1,
      category: "checking" as const,
      account_name: "Closed checking",
      balance_minor: 0,
      signed_minor: 0,
      as_of: "2024-11",
      carried: true,
      stale: true,
      months_old: 12,
    };
    render(<Breakdown snapshot={{ ...SNAPSHOT, accounts: [...SNAPSHOT.accounts, closed] }} users={USERS} currency="USD" />);
    expect(screen.queryByTestId("stale-Closed checking")).not.toBeInTheDocument();
    expect(screen.queryByTestId("stale-hint")).not.toBeInTheDocument();
    expect(screen.getByText("Closed checking")).toBeInTheDocument();
  });
});
