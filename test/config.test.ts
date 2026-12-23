import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";

test("runtime config defaults to a safe local server with faults disabled", () => {
  assert.deepEqual(loadConfig({}), {
    port: 4607,
    bind: "127.0.0.1",
    databasePath: "tablepilot.sqlite",
    rateLimit: 30,
    faults: false,
    publicSiteKey: undefined,
  });
});

test("validates numeric and empty configuration explicitly", () => {
  for (const env of [
    { PORT: "65536" },
    { PORT: "-1" },
    { PORT: "NaN" },
    { RATE_LIMIT: "0" },
    { RATE_LIMIT: "-3" },
    { DB_PATH: "   " },
    { BIND: "   " },
    { BIND: "0.0.0.0/24" },
    { FAULTS: "yes" },
  ])
    assert.throws(() => loadConfig(env), Error);
});

test("fault injection requires a loopback or explicit local container bind", () => {
  assert.equal(loadConfig({ FAULTS: "1" }).faults, true);
  assert.throws(() => loadConfig({ FAULTS: "1", BIND: "0.0.0.0" }), /loopback/);
  assert.equal(
    loadConfig({ FAULTS: "1", BIND: "0.0.0.0", LOCAL_DEMO_CONTAINER: "1" })
      .faults,
    true,
  );
  assert.equal(loadConfig({ BIND: "0.0.0.0" }).faults, false);
});

test("accepts the ephemeral port used by isolated API tests", () => {
  assert.equal(loadConfig({ PORT: "0" }).port, 0);
});
