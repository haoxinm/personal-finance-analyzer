/// <reference lib="dom" />

import { expect, test } from "@playwright/test";

const OWNER = "CSV Test Owner";
const CSV = {
  name: "synthetic-discover.csv",
  mimeType: "text/csv",
  buffer: Buffer.from(
    "Trans. Date,Post Date,Description,Amount,Category\n" +
    '03/19/2024,03/20/2024,"Synthetic Market, North",24.56,Groceries\n' +
    "03/20/2024,03/21/2024,Card auto pay,-13.45,Payments\n",
  ),
};

test("drop a Discover CSV, skip a repeat upload, and view signed transactions", async ({ page }) => {
  const baseUrl = process.env.E2E_BASE_URL;
  if (!baseUrl) throw new Error("E2E_BASE_URL not set — global setup did not run");

  await page.goto(new URL("/settings#users", baseUrl).toString());
  await page.getByLabel("New user name").fill(OWNER);
  await page.getByRole("button", { name: "Add user", exact: true }).click();
  await expect(page.getByText("User added", { exact: true })).toBeVisible();

  await page.goto(new URL("/spending/import", baseUrl).toString());
  await page.getByRole("radio", { name: OWNER, exact: true }).click();

  const dropZone = page.getByRole("button", { name: /Drag PDFs or CSVs here, or click to browse/ });
  const dataTransfer = await page.evaluateHandle(({ name, mimeType, contents }) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([contents], name, { type: mimeType }));
    return transfer;
  }, { name: CSV.name, mimeType: CSV.mimeType, contents: CSV.buffer.toString("utf8") });
  await dropZone.dispatchEvent("dragenter", { dataTransfer });
  await dropZone.dispatchEvent("dragover", { dataTransfer });
  await dropZone.dispatchEvent("drop", { dataTransfer });
  await dataTransfer.dispose();

  const queued = page.getByRole("region", { name: CSV.name, exact: true });
  const submit = queued.getByRole("button", { name: "Import CSV", exact: true });
  await expect(queued.getByText(`Importing for ${OWNER}`, { exact: true })).toBeVisible();
  const desktopViewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, "Queued CSV horizontal page overflow").toBeLessThanOrEqual(1);

  await submit.click();
  await expect(queued.getByText("CSV imported. 2 added · 0 already present")).toBeVisible();
  await queued.getByRole("button", { name: "Dismiss" }).click();

  await page.getByLabel("Choose statement PDFs or transaction CSVs").setInputFiles(CSV);
  await submit.click();
  await expect(queued.getByText("This CSV was already imported. 0 added · 2 already present")).toBeVisible();

  if (desktopViewport) await page.setViewportSize(desktopViewport);
  const statements = page.getByRole("region", { name: "Imported statements" });
  await expect(statements.getByText("Imported from CSV")).toBeVisible();
  await statements.getByRole("link", { name: "View transactions" }).click();

  const table = page.getByRole("table", { name: "Transactions" });
  await expect(table).toHaveAttribute("aria-rowcount", "3");
  const purchase = table.getByRole("row", { name: /Synthetic Market/i });
  await expect(purchase.getByText("$24.56", { exact: true })).toBeVisible();
  const payment = table.getByRole("row", { name: /Card auto pay/i });
  await expect(payment.getByText("-$13.45", { exact: true })).toBeVisible();
  await expect(payment.getByRole("cell", { name: "payment", exact: true })).toBeVisible();
});
