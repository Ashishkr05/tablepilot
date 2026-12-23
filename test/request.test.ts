import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import { readJsonBody, RequestProblem } from "../src/request.ts";

function request(body: Buffer, headers: IncomingMessage["headers"]) {
  return Object.assign(Readable.from([body]), { headers }) as IncomingMessage;
}

test("streamed multibyte JSON is limited by actual byte count", async () => {
  const body = Buffer.from(JSON.stringify({ padding: "漢".repeat(700) }));
  const input = request(body, { "content-type": "application/json" });
  await assert.rejects(
    readJsonBody(input),
    (error: unknown) => error instanceof RequestProblem && error.status === 413,
  );
});

test("JSON content types with parameters and ordinary Unicode remain supported", async () => {
  const input = request(
    Buffer.from('{"slot":"19:00","label":"Crème brûlée"}'),
    {
      "content-type": "application/json; charset=utf-8",
    },
  );
  assert.deepEqual(await readJsonBody(input), {
    slot: "19:00",
    label: "Crème brûlée",
  });
});

test("malformed JSON and non-object JSON return a 400 request problem", async () => {
  for (const body of ["{bad", "[]", "null", '"text"']) {
    const input = request(Buffer.from(body), {
      "content-type": "application/json",
    });
    await assert.rejects(
      readJsonBody(input),
      (error: unknown) =>
        error instanceof RequestProblem && error.status === 400,
    );
  }
});
