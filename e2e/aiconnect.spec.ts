import { test, expect, type Page, type Route } from "@playwright/test";

async function selectLive(page: Page) {
  await page.goto("/");
  await page.getByLabel("Assistant mode").selectOption("live");
  await expect(page.locator("#connectionStatus")).toContainText(
    "No AI Wallet detected",
  );
}

function mockOpenRouter(
  page: Page,
  options: { failExchange?: boolean; waitForAuthorization?: Promise<void> } = {},
) {
  return page.context().route("https://openrouter.ai/**", async (route: Route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/auth") {
      await options.waitForAuthorization;
      const redirect = new URL(url.searchParams.get("callback_url")!);
      redirect.searchParams.set("code", "mock-code");
      redirect.searchParams.set("state", url.searchParams.get("state")!);
      await route.fulfill({ status: 302, headers: { location: redirect.href } });
    } else if (url.pathname === "/api/v1/auth/keys") {
      await route.fulfill({
        status: options.failExchange ? 502 : 200,
        contentType: "application/json",
        body: JSON.stringify(
          options.failExchange
            ? { error: { message: "Mock key exchange unavailable" } }
            : { key: "mock-openrouter-key" },
        ),
      });
    } else if (url.pathname.startsWith("/api/v1/models/")) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ data: { architecture: { input_modalities: ["text"] } } }),
      });
    } else {
      await route.fulfill({ status: 500, body: "Unexpected mocked request" });
    }
  });
}

test("OpenRouter connects only after exchange and restores after reload", async ({
  page,
}) => {
  let authorize!: () => void;
  const authorization = new Promise<void>((resolve) => {
    authorize = resolve;
  });
  await mockOpenRouter(page, { waitForAuthorization: authorization });
  await selectLive(page);

  const popupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Sign in with OpenRouter" }).click();
  const popup = await popupPromise;
  await expect(page.locator("#connectionStatus")).toContainText(
    "Signing in to openrouter",
  );
  await expect(
    page.getByRole("button", { name: "Sign in with OpenRouter" }),
  ).toBeDisabled();
  authorize();

  await expect(page.locator("#connectionStatus")).toContainText(
    "Connected to OpenRouter",
  );
  await expect(page.locator("#note")).toContainText(
    "Connected to OpenRouter. You can now ask the assistant a question.",
  );
  await expect.poll(() => popup.isClosed()).toBe(true);

  await page.reload();
  await expect(page.getByLabel("Assistant mode")).toHaveValue("live");
  await expect(page.locator("#connectionStatus")).toContainText(
    "Connected to OpenRouter",
  );

  await page.getByRole("button", { name: "Sign out of web account" }).click();
  await expect(page.locator("#connectionStatus")).toContainText(
    "No AI Wallet detected",
  );
});

test("callback return with failed credential exchange never reports connected", async ({
  page,
}) => {
  await mockOpenRouter(page, { failExchange: true });
  await selectLive(page);
  const popupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Sign in with OpenRouter" }).click();
  const popup = await popupPromise;

  await expect(page.locator("#connectionStatus")).toContainText(
    "No AI Wallet detected",
  );
  await expect(page.locator("#note")).toContainText(
    "openrouter sign-in failed during provider authorization",
  );
  await expect(page.locator("#connectionStatus")).not.toContainText(
    "Connected to OpenRouter",
  );
  await expect.poll(() => popup.isClosed()).toBe(true);
});

test("cancelling authorization leaves sign-in available", async ({
  page,
}) => {
  await page.context().route("https://openrouter.ai/auth?**", () => new Promise(() => {}));
  await selectLive(page);
  const popupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Sign in with OpenRouter" }).click();
  const popup = await popupPromise;
  await expect(page.locator("#connectionStatus")).toContainText(
    "Signing in to openrouter",
  );
  await page.getByRole("button", { name: "Cancel sign-in" }).click();
  await expect(page.locator("#note")).toContainText(
    "OpenRouter sign-in cancelled",
  );
  await expect.poll(() => popup.isClosed()).toBe(true);
  await expect(
    page.getByRole("button", { name: "Sign in with OpenRouter" }),
  ).toBeEnabled();
});

test("guided mode remains available without a provider connection", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByLabel("Assistant mode")).toHaveValue("script");
  await expect(page.locator("#modeDescription")).toContainText(
    "no account or extension needed",
  );
  await expect(page.getByRole("button", { name: "What times are open?" })).toBeVisible();
});

test("switching assistant modes clears provider-specific conversation history", async ({
  page,
}) => {
  await page.goto("/");
  await page.locator("#prompt").fill("What dinner times are available?");
  await page.locator("#book").click();
  await expect(page.locator("#conversation")).toContainText("I can offer");
  await expect(page.locator("#conversation .user-line")).toHaveCount(1);

  await page.getByLabel("Assistant mode").selectOption("live");
  await expect(page.locator("#conversation .user-line")).toHaveCount(0);
  await expect(page.locator("#conversation")).not.toContainText("I can offer");

  await page.getByLabel("Assistant mode").selectOption("script");
  await expect(page.locator("#conversation .user-line")).toHaveCount(0);
  await expect(page.locator("#conversation")).not.toContainText("I can offer");
});

test("AI Connect callback relays an OAuth result", async ({ page }) => {
  await page.goto("/");
  const state = "tablepilot-callback-test";
  const callback = new URL("/signin-callback.html", page.url());
  callback.searchParams.set("code", "test-code");
  callback.searchParams.set("state", state);

  await page.evaluate((pendingState) => {
    localStorage.setItem(
      "aiconnect:sign-in-window",
      JSON.stringify({
        state: pendingState,
        account: "openrouter",
        expiresAt: Date.now() + 60_000,
      }),
    );
    Object.assign(window, { signInResult: null });
    const channel = new BroadcastChannel(`aiconnect:sign-in:${pendingState}`);
    channel.addEventListener("message", (event) => {
      Object.assign(window, { signInResult: event.data });
      channel.close();
    });
  }, state);

  const callbackPage = await page.context().newPage();
  await callbackPage.goto(callback.href);
  await expect(callbackPage.locator("body")).toContainText(
    "You are signed in. You can close this window.",
  );
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as Window & { signInResult?: unknown }).signInResult,
      ),
    )
    .toMatchObject({ type: "aiconnect:sign-in", state, code: "test-code" });
});

test("root URL routes OAuth returns to the callback handler", async ({ page }) => {
  await page.goto("/");
  const state = "tablepilot-root-callback-test";
  await page.evaluate((pendingState) => {
    localStorage.setItem(
      "aiconnect:sign-in-window",
      JSON.stringify({
        state: pendingState,
        account: "openrouter",
        expiresAt: Date.now() + 60_000,
      }),
    );
    Object.assign(window, { signInResult: null });
    const channel = new BroadcastChannel(`aiconnect:sign-in:${pendingState}`);
    channel.addEventListener("message", (event) => {
      Object.assign(window, { signInResult: event.data });
      channel.close();
    });
  }, state);

  const callback = new URL("/", page.url());
  callback.searchParams.set("code", "test-code");
  callback.searchParams.set("state", state);
  const callbackPage = await page.context().newPage();
  await callbackPage.goto(callback.href);
  await expect(callbackPage.locator("body")).toContainText(
    "You are signed in. You can close this window.",
  );
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as Window & { signInResult?: unknown }).signInResult,
      ),
    )
    .toMatchObject({ type: "aiconnect:sign-in", state, code: "test-code" });
});
