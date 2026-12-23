import {
  runConversation,
  type ChatMessage,
  type ContentPart,
  type ProviderSession,
  type ToolCall,
  type ToolResultPart,
  type ToolSource,
} from "@tensorpass/aiconnect";
import { slots, valid, type Selection } from "./domain.ts";

export type Scenario =
  "book" | "availability" | "restaurant" | "status" | "cancel";

export type ApprovalAction =
  | { kind: "reservation"; selection: Selection }
  | { kind: "cancellation"; receipt: string };

interface Actions {
  available: () => Promise<string[]>;
  restaurant: () => Promise<unknown>;
  status: (receipt?: string) => Promise<unknown>;
  approve: (action: ApprovalAction) => Promise<boolean>;
  reserve: (selection: Selection) => Promise<unknown>;
  cancel: (receipt: string) => Promise<unknown>;
  text?: (delta: string) => void;
  onToolCall?: (call: ToolCall) => void;
  onToolResult?: (call: ToolCall, result: string) => void;
  signal?: AbortSignal;
}

type MessageContent = string | ContentPart[] | ToolResultPart[];

function textOf(content: MessageContent): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function selected(args: Record<string, unknown>): Selection {
  if (
    typeof args.slot !== "string" ||
    typeof args.guests !== "number" ||
    Object.keys(args).length !== 2
  )
    throw Error("Invalid reservation");
  const value: Selection = { slot: args.slot, guests: args.guests };
  if (!valid(value)) throw Error("Invalid reservation");
  return value;
}

function tool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[] = [],
) {
  return {
    name,
    description,
    inputSchema: {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    },
  };
}

export function scripted(
  selection: Selection,
  scenario: Scenario = "book",
  receipt?: string,
): ProviderSession {
  let turn = 0;
  return {
    providerId: "tablepilot-script",
    model: "guided-demo",
    async chat({ messages }) {
      const userIndex = messages.findLastIndex(
        (message) => message.role === "user",
      );
      const result = messages
        .slice(userIndex + 1)
        .reverse()
        .find((message) => message.role === "tool");
      if (result) {
        if (result.name === "check_availability" && scenario === "book") {
          const parsed: unknown = JSON.parse(textOf(result.content));
          const available = Array.isArray(parsed)
            ? parsed.filter(
                (value): value is string => typeof value === "string",
              )
            : [];
          if (!available.includes(selection.slot))
            return {
              model: "guided-demo",
              finishReason: "stop",
              message: {
                role: "assistant",
                content: `${selection.slot} is no longer available. Choose one of the open times and ask again.`,
              },
            };
          return {
            model: "guided-demo",
            finishReason: "toolCalls",
            message: {
              role: "assistant",
              content: "",
              toolCalls: [
                {
                  id: crypto.randomUUID(),
                  name: "reserve_table",
                  arguments: {
                    slot: selection.slot,
                    guests: selection.guests,
                  },
                },
              ],
            },
          };
        }
        let content = "I checked the current server record.";
        try {
          const parsed: unknown = JSON.parse(textOf(result.content));
          if (result.name === "check_availability" && Array.isArray(parsed))
            content = parsed.length
              ? `These dinner times are open: ${parsed.join(", ")}. Which works for you?`
              : "There are no open dinner times right now.";
          const data = recordOf(parsed);
          if (result.name === "check_availability" && !Array.isArray(parsed))
            content =
              Array.isArray(data.available) && data.available.length
                ? `These dinner times are open: ${data.available.join(", ")}. Which works for you?`
                : "There are no open dinner times right now.";
          else if (result.name === "restaurant_information")
            content = `${String(data.name ?? "The Orchard")}: ${String(data.address ?? "118 Orchard Street")}. Dinner service offers window seating for parties of one to four.`;
          else if (result.name === "reservation_status") {
            const bookings = Array.isArray(data.bookings)
              ? data.bookings.map(recordOf)
              : [];
            const found =
              typeof data.receipt === "string" && typeof data.slot === "string"
                ? data
                : typeof data.receipt === "string"
                  ? bookings.find((booking) => booking.receipt === data.receipt)
                  : bookings.find(
                      (booking) =>
                        booking.active === 1 || booking.active === true,
                    );
            content = found
              ? `The server record shows ${found.active ? "confirmed" : "cancelled"} for ${String(found.slot)}, receipt ${String(found.receipt)}.`
              : "I couldn't find that reservation in this session.";
          } else if (result.name === "cancel_reservation")
            content =
              data.outcome === "cancelled"
                ? `The reservation is cancelled. Receipt ${String(data.receipt ?? "confirmed")} remains in the usage ledger.`
                : "The server did not confirm the cancellation.";
          else if (result.name === "reserve_table")
            content =
              data.outcome === "created" || data.outcome === "replayed"
                ? `Your table is confirmed for ${String(data.slot ?? "the requested time")}. Receipt: ${String(data.receipt ?? "shown in your reservation record")}.`
                : `The server could not confirm a reservation: ${String(data.outcome ?? "unknown outcome")}.`;
        } catch {
          content =
            "The server returned a result I could not read. Check the reservation record.";
        }
        return {
          model: "guided-demo",
          finishReason: "stop",
          message: { role: "assistant", content },
        };
      }

      const names: Record<Scenario, string> = {
        book: "check_availability",
        availability: "check_availability",
        restaurant: "restaurant_information",
        status: "reservation_status",
        cancel: "cancel_reservation",
      };
      const name = names[scenario];
      const argumentsFor: Record<string, unknown> =
        (name === "reservation_status" || name === "cancel_reservation") &&
        receipt
          ? { receipt }
          : {};
      turn += 1;
      if (turn > 1)
        return {
          model: "guided-demo",
          finishReason: "stop",
          message: {
            role: "assistant",
            content:
              "The current request is complete. Check the server record for the latest status.",
          },
        };
      return {
        model: "guided-demo",
        finishReason: "toolCalls",
        message: {
          role: "assistant",
          content: "",
          toolCalls: [
            { id: crypto.randomUUID(), name, arguments: argumentsFor },
          ],
        },
      };
    },
  };
}

const system =
  "You are the reservation assistant for The Orchard, a fictional neighborhood restaurant. Be warm, concise and accurate. Use restaurant_information for restaurant questions, check_availability before suggesting times, and reservation_status for booking questions. Ask only for details needed to proceed. Never claim a reservation or cancellation succeeded unless its tool returns a confirmed server result. A reserve_table or cancel_reservation call requires the human approval step. Do not infer booking success from your own text.";

export function run(
  session: ProviderSession,
  prompt: string,
  actions: Actions,
  history: ChatMessage[] = [],
) {
  let mutationAsked = false;
  let mutationExecuted = false;
  let approvedAction: ApprovalAction | undefined;
  const tools: ToolSource = {
    async listTools() {
      return [
        tool(
          "check_availability",
          "Find the currently open dinner seating times.",
          {},
        ),
        tool(
          "restaurant_information",
          "Get verified restaurant details and dinner service information.",
          {},
        ),
        tool(
          "reservation_status",
          "Read a reservation in the current visitor session. Omit receipt to list this session's reservations.",
          { receipt: { type: "string" } },
        ),
        tool(
          "reserve_table",
          "Request a reservation after checking availability. Parties of one to four guests.",
          {
            slot: { type: "string", enum: slots },
            guests: { type: "integer", minimum: 1, maximum: 4 },
          },
          ["slot", "guests"],
        ),
        tool(
          "cancel_reservation",
          "Cancel an active reservation belonging to the current visitor session.",
          { receipt: { type: "string" } },
          ["receipt"],
        ),
      ];
    },
    async callTool(name, args, options) {
      options?.signal?.throwIfAborted();
      if (name === "check_availability")
        return JSON.stringify(await actions.available());
      if (name === "restaurant_information")
        return JSON.stringify(await actions.restaurant());
      if (name === "reservation_status") {
        if (Object.keys(args).some((key) => key !== "receipt"))
          throw Error("Invalid reservation status request");
        if (args.receipt !== undefined && typeof args.receipt !== "string")
          throw Error("Invalid receipt");
        return JSON.stringify(await actions.status(args.receipt));
      }
      if (name === "reserve_table") {
        if (mutationExecuted)
          throw Error("One business operation is allowed per turn");
        const details = selected(args);
        if (
          !approvedAction ||
          approvedAction.kind !== "reservation" ||
          approvedAction.selection.slot !== details.slot ||
          approvedAction.selection.guests !== details.guests
        )
          throw Error("Reservation approval is required");
        mutationExecuted = true;
        return JSON.stringify(await actions.reserve(details));
      }
      if (name === "cancel_reservation") {
        if (mutationExecuted)
          throw Error("One business operation is allowed per turn");
        if (
          Object.keys(args).length !== 1 ||
          typeof args.receipt !== "string" ||
          !args.receipt
        )
          throw Error("A reservation receipt is required");
        if (
          !approvedAction ||
          approvedAction.kind !== "cancellation" ||
          approvedAction.receipt !== args.receipt
        )
          throw Error("Cancellation approval is required");
        mutationExecuted = true;
        return JSON.stringify(await actions.cancel(args.receipt));
      }
      throw Error("Tool is not available");
    },
  };

  return runConversation({
    session,
    tools,
    maxSteps: 6,
    maxToolCalls: 8,
    signal: actions.signal,
    onText: actions.text,
    onToolCall: actions.onToolCall,
    onToolResult: actions.onToolResult,
    messages: history.length
      ? [...history, { role: "user", content: prompt }]
      : [
          { role: "system", content: system },
          { role: "user", content: prompt },
        ],
    approval: {
      policy: {
        rules: [
          { tool: "check_availability", effect: "allow" },
          { tool: "restaurant_information", effect: "allow" },
          { tool: "reservation_status", effect: "allow" },
          { tool: "reserve_table", effect: "ask" },
          { tool: "cancel_reservation", effect: "ask" },
        ],
      },
      ask: async ({ call }) => {
        if (mutationAsked) return "decline";
        if (call.name === "reserve_table") {
          if (mutationAsked) return "decline";
          mutationAsked = true;
          const action: ApprovalAction = {
            kind: "reservation",
            selection: selected(call.arguments),
          };
          const approved = await actions.approve(action);
          if (approved) approvedAction = action;
          return approved ? "approve" : "decline";
        }
        if (call.name === "cancel_reservation") {
          const receipt = call.arguments.receipt;
          if (typeof receipt !== "string") return "decline";
          if (mutationAsked) return "decline";
          mutationAsked = true;
          const action: ApprovalAction = { kind: "cancellation", receipt };
          const approved = await actions.approve(action);
          if (approved) approvedAction = action;
          return approved ? "approve" : "decline";
        }
        return "decline";
      },
    },
  });
}
