import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdir, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "@playwright/test";

const baseURL = "http://127.0.0.1:4621";
const output = fileURLToPath(new URL("../docs/media/", import.meta.url));
await mkdir(output, { recursive: true });
const server = spawn(process.execPath, ["src/server.ts"], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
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
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      if ((await fetch(baseURL)).ok) break;
    } catch {}
    await delay(200);
  }
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || undefined,
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1040 } });
  const page = await context.newPage();
  await page.goto(baseURL, { waitUntil: "networkidle" });
  await page.screenshot({ path: `${output}/desktop.png`, fullPage: true });

  await page.setViewportSize({ width: 820, height: 1180 });
  await page.screenshot({ path: `${output}/tablet.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${output}/mobile.png`, fullPage: true });

  const videoContext = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    recordVideo: { dir: `${output}/video-temp`, size: { width: 1440, height: 1000 } },
  });
  const demo = await videoContext.newPage();
  await demo.goto(baseURL, { waitUntil: "networkidle" });
  await demo.locator("#book").click();
  await demo.getByRole("button", { name: "Approve action" }).click();
  await demo.locator("#check").click();
  await demo.locator("#retry").click();
  await demo.getByRole("button", { name: /reliability lab/i }).click();
  await demo.screenshot({ path: `${output}/reliability.png`, fullPage: true });
  await demo.waitForTimeout(500);
  const video = demo.video();
  await videoContext.close();
  await video.saveAs(`${output}/recovery-walkthrough.webm`);
  await rm(`${output}/video-temp`, { recursive: true, force: true });
  await context.close();
} finally {
  await browser?.close();
  server.kill();
}
