import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";

test("an occupied port reports concise startup guidance and exits", async (t) => {
  const occupied = createServer();
  await new Promise<void>((resolve, reject) => {
    occupied.once("error", reject);
    occupied.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => occupied.close());
  const address = occupied.address();
  assert.ok(address && typeof address !== "string");

  const child = spawn(process.execPath, ["src/lab.ts"], {
    env: {
      ...process.env,
      PORT: String(address.port),
      BIND: "127.0.0.1",
      DB_PATH: ":memory:",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const [code] = (await once(child, "exit")) as [number | null];
  assert.notEqual(code, 0);
  assert.match(stderr, /Port .* is already in use/);
  assert.match(stderr, /PORT to a free port/);
  assert.doesNotMatch(stderr, /Error: listen EADDRINUSE|EADDRINUSE/);
});
