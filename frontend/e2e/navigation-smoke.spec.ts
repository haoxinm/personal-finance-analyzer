/// <reference lib="dom" />

import { expect, test } from "@playwright/test";

// Read-only coverage against the isolated home created by global setup. No assumptions about
// whether another test has already imported data into that home.
for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`routes remain usable at ${viewport.width}px`, async ({ page }) => {
    test.setTimeout(120_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize(viewport);
    const baseUrl = process.env.E2E_BASE_URL;
    if (!baseUrl) throw new Error("E2E_BASE_URL not set — global setup did not run");
    await page.goto(baseUrl);
    for (const path of [
      "/spending", "/spending/transactions", "/spending/review", "/spending/import",
      "/spending/rules", "/spending/layout-mapper", "/tax", "/tax/estimate",
      "/tax/documents", "/tax/import", "/net-worth", "/net-worth/forecast", "/settings",
      "/does-not-exist",
    ]) {
      await page.goto(new URL(path, baseUrl).toString());
      const heading = page.locator("main h1").first();
      await expect(heading, path).toBeVisible();
      if (path === "/does-not-exist") await expect(heading).toHaveText("Page not found");
      else await expect(heading, path).not.toHaveText("Page not found");
      await expect(page.getByRole("navigation", { name: "Main" }), path).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `${path} horizontal page overflow`).toBeLessThanOrEqual(1);
    }
    expect(errors).toEqual([]);
  });
}
