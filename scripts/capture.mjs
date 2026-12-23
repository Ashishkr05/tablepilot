import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdir, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "@playwright/test";

const baseURL = "http://127.0.0.1:4621";
const root = fileURLToPath(new URL("../", import.meta.url));
const output = fileURLToPath(new URL("../docs/media/", import.meta.url));
await mkdir(output, { recursive: true });
const server = spawn(process.execPath, ["src/server.ts"], {
  cwd: root,
  env: {
    ...process.env,
    PORT: "4621",
    BIND: "127.0.0.1",
    DB_PATH: ":memory:",
    FAULTS: "1",
  },
  stdio: "ignore",
});

let browser;
try {
  let ready = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      if ((await fetch(baseURL)).ok) {
        ready = true;
        break;
      }
    } catch {}
    await delay(200);
  }
  if (!ready) throw new Error("The isolated capture server did not start.");

  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || undefined,
  });
  const stills = await browser.newPage({
    viewport: { width: 1440, height: 1040 },
  });
  await stills.goto(baseURL, { waitUntil: "networkidle" });
  await stills.screenshot({ path: `${output}/desktop.png`, fullPage: true });
  for (const [name, width, height] of [
    ["laptop", 1280, 900],
    ["tablet-landscape", 1024, 900],
    ["tablet", 820, 1180],
    ["mobile", 390, 844],
    ["small-phone", 360, 780],
  ]) {
    await stills.setViewportSize({ width, height });
    await stills.screenshot({ path: `${output}/${name}.png`, fullPage: true });
  }

  const videoContext = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    recordVideo: {
      dir: `${output}/video-temp`,
      size: { width: 1440, height: 1000 },
    },
  });
  const page = await videoContext.newPage();
  await page.goto(baseURL, { waitUntil: "networkidle" });
  await page.locator("#bookLabel").waitFor();
  await delay(5500);

  await page.getByRole("button", { name: "What times are open?" }).click();
  await page.locator("#conversation .assistant-line").last().waitFor();
  await page
    .locator("#conversation .assistant-line")
    .last()
    .getByText(/These dinner times are open/)
    .waitFor();
  await delay(8000);

  await page.check("#drop");
  await page
    .locator("#prompt")
    .pressSequentially("Please reserve a table for two at 19:00.", {
      delay: 35,
    });
  await page.locator("#book").click();
  await page.getByRole("button", { name: "Approve action" }).waitFor();
  await delay(7500);
  await page.getByRole("button", { name: "Approve action" }).click();
  await page.getByText("Outcome unknown", { exact: true }).waitFor();
  await delay(7500);

  await page.locator("#check").click();
  await page.locator("#receipts code").waitFor();
  const receipt = await page.locator("#receipts code").innerText();
  await delay(7500);

  await page.locator("#retry").click();
  await page
    .getByText("Same receipt returned. No additional usage.", { exact: true })
    .waitFor();
  if ((await page.locator("#receipts code").innerText()) !== receipt)
    throw new Error("The replay did not return the original receipt.");
  await delay(7500);

  await page.getByRole("button", { name: /reliability lab/i }).click();
  await page.waitForFunction(
    () =>
      document.querySelector("#attempts")?.textContent === "2" &&
      document.querySelector("#replays")?.textContent === "1" &&
      document.querySelector("#units")?.textContent === "1",
  );
  await page.screenshot({ path: `${output}/reliability.png`, fullPage: true });
  await delay(12000);

  const video = page.video();
  await videoContext.close();
  await video.saveAs(`${output}/recovery-walkthrough.webm`);
  await rm(`${output}/video-temp`, { recursive: true, force: true });
  await stills.close();
} finally {
  await browser?.close();
  server.kill();
}
