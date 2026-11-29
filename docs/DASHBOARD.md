# Customizing the Overview

On **Spending → Overview**, *Edit layout* lets you drag panels, resize them from the bottom-right
corner (or use the keyboard: arrows move, Shift+arrows resize, Delete hides), hide built-in panels
and add your own. Layouts are saved per person. The page is one stacked column on narrow screens,
where editing is off.

## Custom panels

*Edit layout → Add panel* offers:

- **Custom panel…** opens an editor with a live preview. A panel is a **query**, a **visualization**
  and a **title**. Edit or duplicate one later with the buttons on its title bar in edit mode.
- **Templates** (Restaurant share of spend, Weekly spend, Top 10 merchants by count, Average
  transaction by month, Spend by category each month) that you can add as they are and tweak.

The dashboard's date range, person filter and currency apply to every custom panel. In the editor
you can instead pin a panel to *the last 7 / 30 / 90 / 180 / 365 days*. A **Number** panel can also
show its change against the previous period (or the same period last year).

### The query language

```
sum(spend) by category where category in (restaurant, grocery) and merchant ~ "costco"
count(txns) by merchant top 10
avg(spend) by month
sum(spend) by week where user = Alex
sum(spend where category = restaurant) / sum(spend) * 100
sum(spend) by month, category top 5 rollup
```

```
query   := expr  ( by GROUP[, GROUP] | where COND [and COND]... | top N [rollup] )...
expr    := arithmetic (+ - * / and parentheses) over numbers and aggregates
agg     := sum|avg|count ( metric [where COND [and COND]...] )      bare `spend` = sum(spend)
metric  := spend | refunds | txns
GROUP   := category | subcategory | merchant | user | account | day | week | month | quarter | year
COND    := field op value
field   := category | subcategory | merchant | user | account | amount
op      := =  !=  in (a, b)  not in (a, b)  ~  !~  >  >=  <  <=
```

Keywords and field names are case-insensitive. Put a name with spaces in quotes
(`category = "Online Shopping"`); categories also work by key (`online_shopping`).

**Measures** follow the rest of the app: `spend` is purchases, fees and interest, with refunds
netted off in `sum`; money leaving you is positive. `avg` and `count` look at spend transactions
only, so `avg(spend) * count(txns)` is gross spend. `refunds` is money returned, shown positive.
Transactions can only be counted: `count(txns)`. Rows you excluded on a statement are never
counted.

**Filters.** `where` after the expression filters everything; `where` inside an aggregate filters
just that aggregate. `~` matches part of a merchant name, case-insensitively, and `*` is a wildcard
(`merchant ~ "cost*whse"`); `!~` negates it. `category = uncategorized` finds transactions with no
category. `amount` is in whole currency units (`amount > 50`) and compares the transaction's own
amount. `user` and `account` take the names you see in the app.

**Grouping.** Up to two groups, at most one of them a time bucket. With a time bucket and one more
group the result has one series per value (`by month, category`). Weeks are ISO weeks.
`top N` keeps the N biggest groups (for a time bucket plus a group, the N biggest series);
`rollup` merges the rest into **Other** (computed from the summed aggregates, so a percentage stays
a true percentage). Without `top`, a single group shows the 50 biggest, and a series split shows 12.

**Arithmetic.** Money divided by money is a ratio; times 100 it is a percentage. Money divided by a
count is money. You cannot add money and a count or multiply two amounts. A bare number next to
money is in whole currency units (`1000 - sum(spend)`). Division by zero shows "—".

### By user mode

With two or more users in scope, the Overview's **By user** view runs every panel once per user.
For a custom panel this adds `by user` to the query. A query with one non-time group
(`sum(spend) by merchant`, with or without `top` / `rollup`) is **limited and ranked within each
user** (each person's own top 5 and their own Other, or their own first 50 groups when there is no
`top`) and drawn as one ranked list (or pie) per user, whatever the chart type; the request carries
`partition_by: "user"` (top at most 100 per user, at most 1,000 rows in all). A plain number or a
time series (`by month`) just gets the user group, as there are no groups to cut off.
A query that already groups by two things has no room for a user group and is shown combined, with
a note. A weekly or daily line or bar series with more than 16 periods for three or more users is
drawn as lines (grouped bars would be slivers), with fewer x-axis labels. Panels grow to fit lists,
tables and per-user figures instead of scrolling (the saved layout is not changed, and panels are
never made smaller than their saved size; while editing the layout the saved sizes are shown). On
narrow screens the per-user "This period vs. last" table becomes one card per user.

### Visualizations

| Query shape | Choices (first is the default) |
|---|---|
| No `by` | Number, Table |
| One group | Bars (horizontal for categories), Lines, Area, Pie, Table, Top list; a time group defaults to Lines (Bars for quarter/year), `top N` to Top list |
| Time bucket + group | Stacked bars, Lines, Area, Bars, Table |
| Two non-time groups | Table, Stacked bars, Bars |

Category colours match the other Overview charts.

### When something is wrong

A panel whose query does not parse, names an unknown category or person, or hits a limit shows an
explanatory card in its own box; the rest of the page is unaffected. In the editor, problems are
marked at the exact character with a suggestion, and unknown category or person names are flagged
before you save.

### Under the hood

The editor parses the text into a small JSON tree and the panel's `config`
(`{ v: 1, title, expr, viz, options }`, stored with the layout) keeps the text. The page sends the
tree plus the dashboard filters to `POST /api/analytics/query`, which validates it again, resolves
names, and runs one `SpendQuery` per distinct aggregate, so no SQL is built from user text and all
values are bound parameters. Limits: 64 terms, 8 levels, 8 distinct aggregates, 16 filters per
scope, 50 values per filter, 5,000 groups per aggregate, `top` at most 100 (per user with `partition_by`, 1,000 rows in all), and a 5 second deadline
per request.
