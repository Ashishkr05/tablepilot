import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledger } from "../src/ledger.ts";
import { run, scripted } from "../src/assistant.ts";
import { slots } from "../src/domain.ts";
const table = { guests: 2, slot: "19:00" };
function generation(db: ReturnType<typeof ledger>, id: string) {
  return db.snapshot(id).generation!;
}
function approve(db: ReturnType<typeof ledger>, id: string, details: typeof table) {
  return db.approve(id, details, generation(db, id));
}
function reserve(db: ReturnType<typeof ledger>, id: string, intent: string) {
  return db.reserve(id, intent, generation(db, id));
}
function cancel(db: ReturnType<typeof ledger>, id: string, receipt: string) {
  return db.cancel(id, receipt, generation(db, id));
}
function file(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "tp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "test.sqlite");
}
test("SDK reads availability and requests the exact selection before executing", async () => {
  const calls: string[] = [];
  await run(scripted(table), "book", {
    available: async () => {
      calls.push("read");
      return slots;
    },
    restaurant: async () => ({ name: "The Orchard" }),
    status: async () => ({ bookings: [] }),
    approve: async (action) => {
      assert.equal(action.kind, "reservation");
      if (action.kind === "reservation")
        assert.deepEqual(action.selection, table);
      calls.push("ask");
      return true;
    },
    reserve: async (value) => {
      assert.deepEqual(value, table);
      calls.push("write");
      return "created";
    },
    cancel: async () => ({ outcome: "cancelled" }),
  });
  assert.deepEqual(calls, ["read", "ask", "write"]);
});
test("SDK decline skips the write", async () => {
  let calls = 0;
  await run(scripted(table), "book", {
    available: async () => slots,
    restaurant: async () => ({ name: "The Orchard" }),
    status: async () => ({ bookings: [] }),
    approve: async () => false,
    reserve: async () => String(++calls),
    cancel: async () => ({ outcome: "cancelled" }),
  });
  assert.equal(calls, 0);
});
test("quota, expired approval and inventory checks cannot block a committed replay", () => {
  let now = 0;
  const db = ledger(":memory:", () => now),
    id = db.open();
  const intents = slots.map(
    (slot) => approve(db, id, { slot, guests: 2 }).intent,
  );
  const first = reserve(db, id, intents[0]);
  for (const key of intents.slice(1, 3))
    assert.equal(reserve(db, id, key).status, 201);
  assert.equal(reserve(db, id, intents[3]).outcome, "quota exhausted");
  now = 121000;
  assert.equal(reserve(db, id, intents[4]).outcome, "expired");
  assert.equal(reserve(db, id, intents[0]).receipt, first.receipt);
  assert.equal(db.snapshot(id).units, 3);
  now = 3600001;
  assert.equal(db.alive(id), false);
  db.close();
});
test("expired sessions cannot replay and explicit revocation removes authority", () => {
  let now = 0;
  const db = ledger(":memory:", () => now),
    id = db.open(),
    committed = approve(db, id, table),
    uncommitted = approve(db, id, { ...table, slot: "19:30" });
  const original = reserve(db, id, committed.intent);
  now = 3600001;
  assert.throws(() => reserve(db, id, uncommitted.intent), /Session expired/);
  assert.throws(() => reserve(db, id, committed.intent), /Session expired/);
  const replacement = db.open();
  assert.notEqual(replacement, id);
  assert.throws(() => reserve(db, id, committed.intent), /Session expired/);
  assert.equal(db.snapshot(replacement).units, 0);
  assert.equal(db.snapshot(id).bookings.length, 0);
  assert.equal(original.status, 201);
  const active = db.open();
  const approved = approve(db, active, table);
  const receipt = reserve(db, active, approved.intent).receipt;
  db.revoke(active);
  assert.throws(() => reserve(db, active, approved.intent), /Session expired/);
  assert.throws(() => cancel(db, active, receipt!), /Session expired/);
  db.close();
});
test("unknown approvals and foreign cancellation are rejected", () => {
  const db = ledger(),
    a = db.open(),
    b = db.open();
  const { intent } = approve(db, a, table);
  assert.throws(() => reserve(db, b, intent), /Approval required/);
  const { receipt } = reserve(db, a, intent);
  assert.throws(() => cancel(db, b, receipt!), /Unknown receipt/);
  assert.equal(db.snapshot(b).units, 0);
  assert.equal(db.snapshot(b).bookings.length, 0);
  db.close();
});
test("reservation, cancellation and reset reject stale sandbox generations", () => {
  const db = ledger();
  const oldSession = db.open();
  const oldGeneration = generation(db, oldSession);
  const oldApproval = approve(db, oldSession, table);
  const oldReceipt = reserve(db, oldSession, oldApproval.intent).receipt!;

  const replacement = db.reset(oldSession, oldGeneration);
  const newGeneration = generation(db, replacement);
  assert.notEqual(newGeneration, oldGeneration);
  assert.throws(() => db.approve(replacement, table, oldGeneration), /Sandbox changed/);
  assert.throws(
    () => db.reserve(replacement, oldApproval.intent, oldGeneration),
    /Sandbox changed/,
  );
  assert.throws(
    () => db.cancel(replacement, oldReceipt, oldGeneration),
    /Sandbox changed/,
  );
  assert.throws(() => db.reset(replacement, oldGeneration), /Sandbox changed/);
  assert.equal(db.snapshot(replacement).bookings.length, 0);
  assert.equal(db.snapshot(replacement).units, 0);

  const fresh = approve(db, replacement, table);
  assert.equal(reserve(db, replacement, fresh.intent).outcome, "created");
  assert.equal(db.snapshot(replacement).units, 1);
  db.close();
});
test("invalid requests cannot receive approvals", () => {
  const db = ledger(),
    id = db.open();
  for (const guests of [0, 1.5, 5])
    assert.throws(() => approve(db, id, { ...table, guests }));
  assert.throws(() => approve(db, id, { ...table, slot: "03:00" }));
  db.close();
});
test("cancellation releases inventory, preserves units and never resurrects on retry", () => {
  const db = ledger(),
    id = db.open();
  const { intent } = approve(db, id, table);
  const { receipt } = reserve(db, id, intent);
  cancel(db, id, receipt!);
  cancel(db, id, receipt!);
  assert.equal(reserve(db, id, intent).outcome, "cancelled");
  assert.equal(reserve(db, id, approve(db, id, table).intent).outcome, "created");
  assert.equal(db.snapshot(id).units, 2);
  db.close();
});
test("a fresh approved intent is a distinct reservation operation", () => {
  const db = ledger(),
    id = db.open();
  const first = approve(db, id, table),
    second = approve(db, id, { ...table, slot: "19:30" });
  assert.notEqual(first.intent, second.intent);
  assert.equal(reserve(db, id, first.intent).outcome, "created");
  assert.equal(reserve(db, id, second.intent).outcome, "created");
  assert.equal(db.snapshot(id).units, 2);
  db.close();
});
test("process restart preserves intent and original receipt", (t) => {
  const path = file(t),
    db = ledger(path),
    id = db.open(),
    { intent } = approve(db, id, table);
  const expectedGeneration = generation(db, id);
  const first = reserve(db, id, intent);
  db.close();
  const next = ledger(path);
  assert.equal(
    next.reserve(id, intent, expectedGeneration).receipt,
    first.receipt,
  );
  assert.equal(next.snapshot(id).units, 1);
  next.close();
});
test("schema version migration adds session generations without deleting sessions", (t) => {
  const path = file(t),
    legacy = new DatabaseSync(path),
    id = "legacy-session";
  legacy.exec(
    "CREATE TABLE sessions(id TEXT PRIMARY KEY, expires INTEGER NOT NULL)",
  );
  legacy
    .prepare("INSERT INTO sessions VALUES (?,?)")
    .run(id, Date.now() + 60000);
  legacy.close();
  const db = ledger(path),
    snapshot = db.snapshot(id),
    versionDb = new DatabaseSync(path);
  assert.equal(db.alive(id), true);
  assert.equal(typeof snapshot.generation, "string");
  assert.equal(
    Number(versionDb.prepare("PRAGMA user_version").get()!.user_version),
    1,
  );
  versionDb.close();
  db.close();
});
test("a metering failure rolls back inventory and leaves the approval usable", (t) => {
  const path = file(t),
    db = ledger(path),
    id = db.open(),
    { intent } = approve(db, id, table);
  const fault = new DatabaseSync(path);
  fault.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON units BEGIN SELECT RAISE(ABORT,'meter offline'); END;",
  );
  assert.throws(() => reserve(db, id, intent), /meter offline/);
  assert.equal(db.snapshot(id).bookings.length, 0);
  assert.equal(db.snapshot(id).units, 0);
  fault.exec("DROP TRIGGER fail");
  fault.close();
  assert.equal(reserve(db, id, intent).status, 201);
  db.close();
});
async function api(
  t: TestContext,
  limit = 500,
  faults = "1",
  publicSiteKey?: string,
) {
  const server = spawn(process.execPath, ["src/server.ts"], {
    env: {
      ...process.env,
      PORT: "0",
      DB_PATH: ":memory:",
      FAULTS: faults,
      BIND: "127.0.0.1",
      RATE_LIMIT: String(limit),
      PUBLIC_SITE_KEY: publicSiteKey,
    },
  });
  t.after(() => {
    server.kill();
  });
  const [line] = await once(server.stdout, "data");
  const url = line.toString().trim();
  let cookie = "";
  let expectedGeneration = "";
  async function post(
    path: string,
    data: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ) {
    const mutation = ["approve", "reserve", "cancel"].includes(path);
    const reset = path === "session" && data.reset === true;
    const r = await fetch(url + "/" + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-TablePilot": "1",
        cookie,
        ...headers,
      },
      body: JSON.stringify(
        mutation || reset ? { ...data, expectedGeneration } : data,
      ),
    });
    if (r.headers.has("set-cookie"))
      cookie = r.headers.get("set-cookie")!.split(";")[0];
    const result = (await r.clone().json().catch(() => undefined)) as
      | { generation?: unknown }
      | undefined;
    if (typeof result?.generation === "string")
      expectedGeneration = result.generation;
    return r;
  }
  post.cookie = () => cookie;
  await post("session");
  return post;
}
test("session exposes the configured public AI Connect site key", async (t) => {
  const post = await api(t, 500, "0", "tpk_test_tablepilot");
  const response = await post("status");
  assert.equal((await response.json()).siteKey, "tpk_test_tablepilot");
});
test("100 simultaneous distinct approved intents compete for one table", async (t) => {
  const post = await api(t);
  const intents = await Promise.all(
    Array.from({ length: 100 }, () =>
      post("approve", table).then((r) => r.json()),
    ),
  );
  const results = await Promise.all(
    intents.map((i) => post("reserve", i).then((r) => r.json())),
  );
  assert.equal(results.filter((x) => x.outcome === "created").length, 1);
  assert.equal(results.filter((x) => x.outcome === "occupied").length, 99);
  const status = await (await post("status")).json();
  assert.equal(status.units, 1);
  assert.equal(status.bookings.length, 1);
});
test("interrupted HTTP response and eight concurrent retries share a receipt", async (t) => {
  const post = await api(t);
  const approval = await (await post("approve", table)).json();
  await assert.rejects(
    post("reserve", { ...approval, drop: true }).then((r) => r.json()),
    TypeError,
  );
  const original = await (await post("status")).json();
  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      post("reserve", approval).then((r) => r.json()),
    ),
  );
  assert.ok(
    results.every(
      (x) =>
        x.outcome === "replayed" && x.receipt === original.bookings[0].receipt,
    ),
  );
  assert.equal((await (await post("status")).json()).units, 1);
});
test("HTTP origin, cookie and immutable approval enforcement", async (t) => {
  const post = await api(t);
  assert.equal(
    (await post("status", {}, { Origin: "https://example.org" })).status,
    403,
  );
  assert.equal((await post("status", {}, { cookie: "" })).status, 401);
  assert.equal(
    (await post("status", {}, { "Content-Type": "text/plain" })).status,
    400,
  );
  const approval = await (await post("approve", table)).json();
  assert.equal((await post("approve", { ...table, extra: true })).status, 400);
  assert.equal((await post("approve", { slot: 19, guests: "2" })).status, 400);
  assert.equal((await post("reserve", { ...approval, guests: 4 })).status, 400);
  assert.equal(
    (await post("reserve", { ...approval, drop: "true" })).status,
    400,
  );
  const previousGeneration = (await (await post("status")).json()).generation;
  const reset = await post("session", { reset: true });
  assert.equal((await reset.json()).sessionCreated, true);
  const newGeneration = (await (await post("status")).json()).generation;
  assert.notEqual(newGeneration, previousGeneration);
  assert.equal((await post("reserve", approval)).status, 403);
});
test("sandbox reset revokes the previous cookie and its committed operations", async (t) => {
  const post = await api(t);
  const approval = await (await post("approve", table)).json();
  const result = await (await post("reserve", approval)).json();
  const oldCookie = post.cookie();

  assert.equal((await (await post("session")).json()).sessionCreated, false);
  assert.equal(
    (await post("session", { reset: true, unexpected: true })).status,
    400,
  );
  assert.equal((await post("status", {}, { cookie: oldCookie })).status, 200);
  await post("session", { reset: true });
  assert.equal((await post("status", {}, { cookie: oldCookie })).status, 401);
  assert.equal(
    (await post("reserve", approval, { cookie: oldCookie })).status,
    401,
  );
  assert.equal((await post("status")).status, 200);
  assert.ok(result.receipt);
});
test("multibyte request bodies are limited by bytes", async (t) => {
  const post = await api(t);
  const response = await post("status", { padding: "漢".repeat(700) });
  assert.equal(response.status, 413);
});
test("normal execution keeps fault injection disabled", async (t) => {
  const post = await api(t, 500, "0");
  const approval = await (await post("approve", table)).json();
  const result = await (
    await post("reserve", { ...approval, drop: true })
  ).json();
  assert.equal(result.outcome, "created");
  assert.equal((await (await post("status")).json()).faults, false);
});
test("fault injection is enabled only by the explicit local lab setting", async (t) => {
  const post = await api(t, 500, "1");
  assert.equal((await (await post("status")).json()).faults, true);
});
test("request limit returns 429 with Retry-After", async (t) => {
  const post = await api(t, 2);
  await post("status");
  await post("status");
  const r = await post("status");
  assert.equal(r.status, 429);
  assert.ok(Number(r.headers.get("retry-after")) > 0);
});
