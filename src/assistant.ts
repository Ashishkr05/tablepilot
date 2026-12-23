import {
  runConversation,
  type ProviderSession,
  type ToolSource,
} from "@tensorpass/aiconnect";
import { slots, valid, type Selection } from "./domain.ts";

export function scripted(
  selection: Selection,
  readOnly = false,
): ProviderSession {
  let step = 0;
  return {
    providerId: "script",
    model: "scripted",
    async chat() {
      const name = step++ === 0 ? "check_availability" : "reserve_table";
      if (step > 2 || (step === 2 && readOnly))
        return {
          model: "scripted",
          finishReason: "stop",
          message: { role: "assistant", content: "Consult the server record." },
        };
      return {
        model: "scripted",
        finishReason: "toolCalls",
        message: {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              name,
              id: crypto.randomUUID(),
              arguments: name === "reserve_table" ? { ...selection } : {},
            },
          ],
        },
      };
    },
  };
}
interface Actions {
  available: () => Promise<string[]>;
  approve: (details: Selection) => Promise<boolean>;
  reserve: () => Promise<string>;
  text?: (delta: string) => void;
  signal?: AbortSignal;
}
function selection(args: Record<string, unknown>) {
  const value = { slot: String(args.slot), guests: Number(args.guests) };
  if (
    !valid(value) ||
    typeof args.slot !== "string" ||
    typeof args.guests !== "number" ||
    Object.keys(args).length !== 2
  )
    throw Error("Invalid reservation");
  return value;
}
export function run(
  session: ProviderSession,
  prompt: string,
  actions: Actions,
) {
  let asked = false,
    used = false;
  const tools: ToolSource = {
    async listTools() {
      return [
        {
          name: "check_availability",
          description:
            "Read available dinner slots for the single demo service.",
          inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
        },
        {
          name: "reserve_table",
          description:
            "Request one booking after checking availability. One to four guests.",
          inputSchema: {
            type: "object",
            properties: {
              slot: { type: "string", enum: slots },
              guests: { type: "integer", minimum: 1, maximum: 4 },
            },
            required: ["slot", "guests"],
            additionalProperties: false,
          },
        },
      ];
    },
    async callTool(name, args) {
      if (name === "check_availability")
        return JSON.stringify(await actions.available());
      if (name !== "reserve_table" || used)
        throw Error("Only one reservation per turn");
      selection(args);
      used = true;
      return actions.reserve();
    },
  };
  return runConversation({
    session,
    tools,
    maxSteps: 4,
    maxToolCalls: 4,
    signal: actions.signal,
    onText: actions.text,
    messages: [
      {
        role: "system",
        content:
          "You serve one fictional dinner service. Check availability before booking. Only request a reservation when explicitly asked. Never claim success without a confirmed result. Stop on an unknown outcome.",
      },
      { role: "user", content: prompt },
    ],
    approval: {
      policy: {
        rules: [
          { tool: "check_availability", effect: "allow" },
          { tool: "reserve_table", effect: "ask" },
        ],
      },
      ask: async ({ call }) => {
        if (asked || call.name !== "reserve_table") return "decline";
        asked = true;
        return (await actions.approve(selection(call.arguments)))
          ? "approve"
          : "decline";
      },
    },
  });
}
