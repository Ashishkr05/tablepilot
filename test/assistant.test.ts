import { test } from "node:test";
import assert from "node:assert/strict";
import type {
  ChatMessage,
  ProviderSession,
  ToolCall,
} from "@tensorpass/aiconnect";
import { run } from "../src/assistant.ts";
import { slots } from "../src/domain.ts";

const table = { slot: "19:00", guests: 2 };

function toolCall(name: string, args: Record<string, unknown>): ToolCall {
  return { id: crypto.randomUUID(), name, arguments: args };
}

function actions(overrides: Partial<Parameters<typeof run>[2]> = {}) {
  return {
    available: async () => slots,
    restaurant: async () => ({ name: "The Orchard" }),
    status: async () => ({ bookings: [] }),
    approve: async () => true,
    reserve: async () => ({ outcome: "created", receipt: "receipt-1" }),
    cancel: async () => ({ outcome: "cancelled", receipt: "receipt-1" }),
    ...overrides,
  };
}

test("AI Connect tool loop carries multi-turn history and returns actual tool results", async () => {
  const seen: ChatMessage[][] = [];
  const definitions: string[][] = [];
  const session: ProviderSession = {
    providerId: "test-provider",
    model: "test-model",
    async chat(request) {
      seen.push(request.messages);
      definitions.push((request.tools ?? []).map((entry) => entry.name));
      const userIndex = request.messages.findLastIndex(
        (message) => message.role === "user",
      );
      const currentTools = request.messages
        .slice(userIndex + 1)
        .filter((message) => message.role === "tool");
      if (!currentTools.length && request.messages.at(-1)?.role === "user") {
        const prompt = String(request.messages.at(-1)?.content);
        if (/open/i.test(prompt))
          return {
            model: "test-model",
            finishReason: "toolCalls",
            message: {
              role: "assistant",
              content: "",
              toolCalls: [toolCall("check_availability", {})],
            },
          };
        return {
          model: "test-model",
          finishReason: "toolCalls",
          message: {
            role: "assistant",
            content: "",
            toolCalls: [toolCall("reserve_table", table)],
          },
        };
      }
      request.onText?.("The server result is ready.");
      return {
        model: "test-model",
        finishReason: "stop",
        message: { role: "assistant", content: "The server result is ready." },
      };
    },
  };
  const streamed: string[] = [];
  const first = await run(
    session,
    "Which times are open?",
    actions({ text: (part) => streamed.push(part) }),
  );
  assert.ok(
    first.some(
      (message) =>
        message.role === "tool" && message.name === "check_availability",
    ),
  );
  assert.deepEqual(definitions[0], [
    "check_availability",
    "restaurant_information",
    "reservation_status",
    "reserve_table",
    "cancel_reservation",
  ]);
  const writes: unknown[] = [];
  const second = await run(
    session,
    "Book 19:00 for two",
    actions({
      reserve: async (selection) => {
        writes.push(selection);
        return { outcome: "created", receipt: "receipt-1" };
      },
    }),
    first,
  );
  assert.deepEqual(writes, [table]);
  assert.ok(
    seen[2].some(
      (message) =>
        message.role === "tool" && message.name === "check_availability",
    ),
  );
  assert.ok(
    second.some(
      (message) => message.role === "tool" && message.name === "reserve_table",
    ),
  );
  assert.ok(streamed.includes("The server result is ready."));
});

test("mutating tool execution requires human approval", async () => {
  let providerCalls = 0;
  const session: ProviderSession = {
    providerId: "test-provider",
    model: "test-model",
    async chat() {
      providerCalls += 1;
      if (providerCalls > 1)
        return {
          model: "test-model",
          finishReason: "stop",
          message: { role: "assistant", content: "No booking was made." },
        };
      return {
        model: "test-model",
        finishReason: "toolCalls",
        message: {
          role: "assistant",
          content: "",
          toolCalls: [toolCall("reserve_table", table)],
        },
      };
    },
  };
  let writes = 0;
  let asked = 0;
  await run(
    session,
    "Book a table",
    actions({
      approve: async (action) => {
        asked += 1;
        assert.equal(action.kind, "reservation");
        return false;
      },
      reserve: async () => {
        writes += 1;
        return { outcome: "created" };
      },
    }),
  );
  assert.equal(asked, 1);
  assert.equal(writes, 0);
});

test("provider and read-tool failures remain visible to the conversation", async () => {
  let calls = 0;
  const session: ProviderSession = {
    providerId: "test-provider",
    model: "test-model",
    async chat(request) {
      calls += 1;
      if (calls === 1)
        return {
          model: "test-model",
          finishReason: "toolCalls",
          message: {
            role: "assistant",
            content: "",
            toolCalls: [toolCall("check_availability", {})],
          },
        };
      return {
        model: "test-model",
        finishReason: "stop",
        message: {
          role: "assistant",
          content: "The tool result was considered.",
        },
      };
    },
  };
  const messages = await run(
    session,
    "Find a time",
    actions({
      available: async () => {
        throw Error("availability service unavailable");
      },
    }),
  );
  assert.ok(
    messages.some(
      (message) =>
        message.role === "tool" &&
        /availability service unavailable/.test(String(message.content)),
    ),
  );

  const failing: ProviderSession = {
    providerId: "test-provider",
    model: "test-model",
    async chat() {
      throw Error("provider unavailable");
    },
  };
  await assert.rejects(
    run(failing, "Hello", actions()),
    /provider unavailable/,
  );
});

test("aborted conversation does not call the provider or execute a tool", async () => {
  const abort = new AbortController();
  abort.abort();
  let calls = 0;
  const session: ProviderSession = {
    providerId: "test-provider",
    model: "test-model",
    async chat() {
      calls += 1;
      throw Error("must not call");
    },
  };
  await assert.rejects(
    run(session, "Cancel", { ...actions(), signal: abort.signal }),
  );
  assert.equal(calls, 0);
});
