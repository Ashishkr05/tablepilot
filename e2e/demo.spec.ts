import { test, expect } from "@playwright/test";
test("recover after interrupted commit and replay after refresh", async ({
  page,
}) => {
  await page.goto("/");
  await page.click("#book");
  await page.getByText("Approve", { exact: true }).click();
  await expect(page.locator("#state")).toHaveText("Outcome unknown");
  await page.click("#check");
  await expect(page.locator("#units")).toHaveText("1");
  const receipt = await page.locator("#receipts code").innerText();
  await page.reload();
  await page.click("#retry");
  await expect(page.locator("#attempts")).toHaveText("2");
  await expect(page.locator("#replays")).toHaveText("1");
  await expect(page.locator("#receipts code")).toHaveText(receipt);
  await expect(page.locator("#units")).toHaveText("1");
  await page.click("#receipts button");
  await page.getByText("Approve", { exact: true }).click();
  await expect(page.locator("#active")).toHaveText("0");
  await page.click("#retry");
  await expect(page.locator("#attempts")).toHaveText("3");
  await expect(page.locator("#active")).toHaveText("0");
});
test("phone layout, decline and normal commit", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 780 });
  await page.goto("/");
  await page.click("#book");
  await page.getByText("Decline", { exact: true }).click();
  await expect(page.locator("#note")).toContainText("Declined");
  await expect(page.locator("#attempts")).toHaveText("0");
  await page.uncheck("#drop");
  await page.click("#book");
  await page.getByText("Approve", { exact: true }).click();
  await expect(page.locator("#active")).toHaveText("1");
  expect(
    await page.evaluate(() => document.body.scrollWidth <= innerWidth),
  ).toBe(true);
});
