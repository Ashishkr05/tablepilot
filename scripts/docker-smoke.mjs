import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const baseURL = process.env.TABLEPILOT_URL || "http://127.0.0.1:4608";
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || undefined,
});
const restartCheck = process.argv.includes("--restart");
const statePath = fileURLToPath(
  new URL("../tmp/docker-smoke-state.json", import.meta.url),
);
try {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    ...(restartCheck ? { storageState: statePath } : {}),
  });
  const page = await context.newPage();
  const response = await page.goto(baseURL, { waitUntil: "networkidle" });
  assert.equal(response?.status(), 200, "container serves the application");
  assert.equal(await page.locator("main").count(), 1, "HTML is available");
  assert.equal((await fetch(`${baseURL}/callback.js`)).status, 200);
  await page.waitForFunction(() =>
    document.querySelector("#note")?.textContent?.startsWith("Guided demo"),
  );
  if (restartCheck) {
    await page.waitForFunction(
      () =>
        document.querySelector("#active")?.textContent === "0" &&
        document.querySelector("#units")?.textContent === "1" &&
        document.querySelector("#attempts")?.textContent === "2" &&
        document.querySelector("#replays")?.textContent === "1",
    );
    console.log(
      "Docker restart preserved the session booking ledger and usage.",
    );
    await context.close();
  } else {
    await page.check("#drop");
    await page.locator("#book").click();
    await page.getByRole("button", { name: "Approve action" }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    await page.waitForFunction(
      () => document.querySelector("#state")?.textContent === "Outcome unknown",
    );
    await page.locator("#check").click();
    await page.waitForFunction(
      () => document.querySelector("#attempts")?.textContent === "1",
    );
    const receipt = await page.locator("#receipts code").innerText();
    await page.locator("#retry").click();
    await page.waitForFunction(
      () =>
        document.querySelector("#replays")?.textContent === "1" &&
        document.querySelector("#attempts")?.textContent === "2",
    );
    assert.equal(await page.locator("#receipts code").innerText(), receipt);
    assert.equal(await page.locator("#units").innerText(), "1");
    await page.locator("#receipts button").click();
    await page.getByRole("button", { name: "Approve action" }).click();
    await page.waitForFunction(
      () => document.querySelector("#active")?.textContent === "0",
    );
    await mkdir(fileURLToPath(new URL("../tmp/", import.meta.url)), {
      recursive: true,
    });
    await context.storageState({ path: statePath });
    console.log(
      "Docker booking, interruption, reconciliation, replay, usage and cancellation verified.",
    );
  }
} finally {
  await browser.close();
}
