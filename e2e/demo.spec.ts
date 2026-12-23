import { test, expect } from "@playwright/test";
test("reservation action follows the selected time and party size", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("#bookLabel")).toHaveText("Reserve for 2 at 19:00");
  await page.getByLabel("Party size").selectOption("3");
  await page.getByRole("button", { name: "19:30, available" }).click();
  await expect(page.locator("#bookLabel")).toHaveText("Reserve for 3 at 19:30");
  await page.locator("#book").click();
  await expect(page.locator("#action")).toHaveText("Reserve 19:30?");
  await expect(page.locator("#details")).toContainText("3 guests");
  await page.getByText("Not now", { exact: true }).click();
  await expect(page.locator("#attempts")).toHaveText("0");
});

test("a stale approval cannot write into the replacement sandbox", async ({
  browser,
}) => {
  const context = await browser.newContext();
  const firstTab = await context.newPage();
  const secondTab = await context.newPage();
  try {
    await firstTab.goto("/");
    await firstTab.locator("#book").click();
    await expect(firstTab.locator("#action")).toHaveText("Reserve 19:00?");

    await secondTab.goto("/");
    await secondTab.locator("#reset").click();
    await expect(secondTab.locator("#action")).toHaveText(
      "Start a new dinner service?",
    );
    await secondTab.getByRole("button", { name: "Approve action" }).click();
    await expect(secondTab.locator("#state")).toHaveText(
      "Ready to plan your evening",
    );

    await firstTab.getByRole("button", { name: "Approve action" }).click();
    await expect(firstTab.locator("#note")).toContainText(/sandbox changed/i);
    await secondTab.locator("#check").click();
    await expect(secondTab.locator("#active")).toHaveText("0");
    await expect(secondTab.locator("#units")).toHaveText("0");

    await secondTab.locator("#book").click();
    await secondTab.getByRole("button", { name: "Approve action" }).click();
    await expect(secondTab.locator("#active")).toHaveText("1");
    await expect(secondTab.locator("#units")).toHaveText("1");
  } finally {
    await context.close();
  }
});

test("read-only assistant questions remain available after booking and at quota", async ({
  page,
}) => {
  await page.goto("/");
  for (const time of ["18:00", "18:30", "19:00"]) {
    await page.getByRole("button", { name: `${time}, available` }).click();
    await page.locator("#book").click();
    await page.getByRole("button", { name: "Approve action" }).click();
    await expect(page.locator("#units")).toHaveText(String(
      ["18:00", "18:30", "19:00"].indexOf(time) + 1,
    ));
  }

  for (const [question, answer] of [
    ["What dinner times are available?", "I can offer"],
    ["Tell me about The Orchard.", "The Orchard is at"],
    ["What is my reservation status?", "Your reservation is confirmed"],
  ]) {
    await page.locator("#prompt").fill(question);
    await expect(page.locator("#book")).toBeEnabled();
    await page.locator("#book").click();
    await expect(page.locator("#conversation .assistant-line").last()).toContainText(
      answer,
    );
  }
  await expect(page.locator("#units")).toHaveText("3");
  await expect(page.locator("#attempts")).toHaveText("3");

  await page.getByRole("button", { name: "20:30, available" }).click();
  await page.locator("#prompt").fill("Please reserve a table at 20:30.");
  await page.locator("#book").click();
  await expect(page.locator("#note")).toContainText("no booking units left");
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(page.locator("#units")).toHaveText("3");
  await expect(page.locator("#attempts")).toHaveText("3");
});

test("long conversation stays in the page flow and remains scrollable", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const questions = [
    "What dinner times are available?",
    "Tell me about The Orchard.",
    "What is my reservation status?",
    "Which times are open this evening?",
    "What is the restaurant address?",
    "Can you check my reservation status?",
  ];
  for (let index = 0; index < questions.length; index += 1) {
    await page.locator("#prompt").fill(questions[index]);
    await page.locator("#book").click();
    await expect(page.locator("#conversation .user-line")).toHaveCount(index + 1);
    await expect(page.locator("#book")).toBeEnabled();
  }

  const conversation = page.locator("#conversation");
  await expect(conversation.locator(".user-line")).toHaveCount(questions.length);
  await expect(conversation.locator(".assistant-line")).toHaveCount(
    questions.length,
  );
  for (const question of questions)
    await expect(conversation).toContainText(question);
  const layout = await conversation.evaluate((element) => ({
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
    overflowY: getComputedStyle(element).overflowY,
  }));
  expect(layout.scrollHeight).toBeLessThanOrEqual(layout.clientHeight);
  expect(layout.overflowY).toBe("visible");

  await conversation.scrollIntoViewIfNeeded();
  const before = await page.evaluate(() => window.scrollY);
  const box = await conversation.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await page.mouse.wheel(0, 500);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(before);
});

test("recover after interrupted commit and replay after refresh", async ({
  page,
}) => {
  await page.goto("/");
  await page.check("#drop");
  await page.click("#book");
  await page.getByRole("button", { name: "Approve action" }).click();
  await expect(page.locator("#state")).toHaveText("Outcome unknown");
  await expect(page.locator("#book")).toBeDisabled();
  await page.click("#check");
  await expect(page.locator("#units")).toHaveText("1");
  await expect(page.locator("#attempts")).toHaveText("1");
  const receipt = await page.locator("#receipts code").innerText();
  await page.reload();
  await page.click("#retry");
  await expect(page.locator("#attempts")).toHaveText("2");
  await expect(page.locator("#replays")).toHaveText("1");
  await expect(page.locator("#receipts code")).toHaveText(receipt);
  await expect(page.locator("#units")).toHaveText("1");
  await page.click("#receipts button");
  await page.getByRole("button", { name: "Approve action" }).click();
  await expect(page.locator("#active")).toHaveText("0");
  await page.click("#retry");
  await expect(page.locator("#attempts")).toHaveText("3");
  await expect(page.locator("#active")).toHaveText("0");
});
test("phone layout, decline and normal commit", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 780 });
  await page.goto("/");
  await page.click("#book");
  await page.getByText("Not now", { exact: true }).click();
  await expect(page.locator("#note")).toContainText(/declined/i);
  await expect(page.locator("#attempts")).toHaveText("0");
  await expect(page.locator("#drop")).not.toBeChecked();
  await page.click("#book");
  await page.getByRole("button", { name: "Approve action" }).click();
  await expect(page.locator("#active")).toHaveText("1");
  expect(
    await page.evaluate(() => document.body.scrollWidth <= innerWidth),
  ).toBe(true);
});

test("confirmed reservation stays confirmed when status refresh fails", async ({
  page,
}) => {
  await page.goto("/");
  await page.uncheck("#drop");
  let statusReads = 0,
    failRefresh = true;
  await page.route("**/status", (route) =>
    statusReads++ === 0 || !failRefresh ? route.continue() : route.abort(),
  );
  await page.click("#book");
  await page.getByRole("button", { name: "Approve action" }).click();
  await expect(page.locator("#state")).toHaveText("Reservation confirmed");
  await expect(page.locator("#note")).toContainText("refresh failed");
  await expect(page.locator("#hint")).toContainText("stale");
  await expect(page.locator("#hint")).toContainText(/Receipt: [a-f0-9-]{36}/);
  await expect(page.locator("#retry")).toBeEnabled();
  failRefresh = false;
  await page.click("#check");
  await expect(page.locator("#active")).toHaveText("1");
  await expect(page.locator("#attempts")).toHaveText("1");
  await expect(page.locator("#note")).toHaveText("Server record refreshed.");
});

test("confirmed cancellation stays confirmed when status refresh returns 429", async ({
  page,
}) => {
  await page.goto("/");
  await page.uncheck("#drop");
  await page.click("#book");
  await page.getByRole("button", { name: "Approve action" }).click();
  await expect(page.locator("#active")).toHaveText("1");
  await page.route("**/status", (route) =>
    route.fulfill({
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "30" },
      body: JSON.stringify({ error: "Rate limit reached. Retry in 30s." }),
    }),
  );
  await page.locator("#receipts button").click();
  await page.getByRole("button", { name: "Approve action" }).click();
  await expect(page.locator("#note")).toContainText("Cancellation confirmed");
  await expect(page.locator("#note")).toContainText("refresh failed");
  await expect(page.locator("#hint")).toContainText("stale");
  await expect(page.locator("#active")).toHaveText("0");
});

test("replayed reservation stays replayed when its dashboard refresh fails", async ({
  page,
}) => {
  await page.goto("/");
  await page.uncheck("#drop");
  await page.click("#book");
  await page.getByRole("button", { name: "Approve action" }).click();
  await expect(page.locator("#units")).toHaveText("1");
  const receipt = await page.locator("#receipts code").innerText();
  await page.route("**/status", (route) => route.abort());
  await page.click("#retry");
  await expect(page.locator("#note")).toContainText("Same receipt returned");
  await expect(page.locator("#note")).toContainText("refresh failed");
  await expect(page.locator("#hint")).toContainText(receipt);
  await expect(page.locator("#units")).toHaveText("1");
  await expect(page.locator("#replays")).toHaveText("0");
  await page.getByRole("button", { name: "18:00" }).click();
  await expect(page.locator("#book")).toBeEnabled();
});

test("server commit followed by an HTTP 500 is reconciled without a new write", async ({
  page,
}) => {
  await page.goto("/");
  await page.uncheck("#drop");
  await page.route("**/reserve", async (route) => {
    await route.fetch();
    await route.fulfill({
      status: 500,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ error: "Simulated gateway failure after commit" }),
    });
  });
  await page.click("#book");
  await page.getByRole("button", { name: "Approve action" }).click();
  await expect(page.locator("#state")).toHaveText("Outcome unknown");
  await expect(page.locator("#book")).toBeDisabled();
  await expect(page.locator("#attempts")).toHaveText("0");
  await page.unroute("**/reserve");
  await page.click("#check");
  await expect(page.locator("#state")).toHaveText("Reservation confirmed");
  await expect(page.locator("#units")).toHaveText("1");
  await expect(page.locator("#attempts")).toHaveText("1");
});

test("new sandbox clears an unresolved operation from the old session", async ({
  page,
}) => {
  await page.goto("/");
  await page.check("#drop");
  await page.click("#book");
  await page.getByRole("button", { name: "Approve action" }).click();
  await expect(page.locator("#state")).toHaveText("Outcome unknown");
  await page.click("#reset");
  await page.getByRole("button", { name: "Approve action" }).click();
  await expect(page.locator("#units")).toHaveText("0");
  await expect(page.locator("#retry")).toBeDisabled();
  await expect(page.locator("#book")).toBeEnabled();
});

test("a lost cookie clears a legacy intent when a new session is created", async ({
  page,
}) => {
  await page.addInitScript(() =>
    sessionStorage.setItem("tp-intent-v2", "legacy-intent-from-old-session"),
  );
  await page.goto("/");
  await expect(page.locator("#book")).toBeEnabled();
  await expect(page.locator("#retry")).toBeDisabled();
  await expect(page.locator("#note")).toContainText(
    "session is no longer available",
  );
});

test("Escape closes approval dialog and declines without a write", async ({
  page,
}) => {
  await page.goto("/");
  await page.locator("#book").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.locator("#attempts")).toHaveText("0");
  await expect(page.locator("#note")).toContainText(/declined/i);
});

test("Stop closes a pending approval and prevents the reservation write", async ({
  page,
}) => {
  await page.goto("/");
  await page.locator("#book").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await page.locator("#stopApproval").click();
  await expect(dialog).toBeHidden();
  await expect(page.locator("#note")).toContainText("Assistant stopped");
  await expect(page.locator("#attempts")).toHaveText("0");
});

test("Tab and Enter approve the focused reservation action", async ({
  page,
}) => {
  await page.goto("/");
  await page.uncheck("#drop");
  await page.locator("#book").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("button", { name: "Approve action" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(page.locator("#active")).toHaveText("1");
});

test("tablet reservation layout has no horizontal overflow", async ({
  page,
}) => {
  await page.setViewportSize({ width: 820, height: 1180 });
  await page.goto("/");
  expect(
    await page.evaluate(() => document.body.scrollWidth <= innerWidth),
  ).toBe(true);
  await page.getByRole("button", { name: "Reliability lab" }).click();
  expect(
    await page.evaluate(() => document.body.scrollWidth <= innerWidth),
  ).toBe(true);
});
