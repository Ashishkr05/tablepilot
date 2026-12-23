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
          const request = String(messages[userIndex]?.content ?? "");
          const { slot: requestedTime, guests } = parseGuidedRequest(request);
          if (guests !== undefined && guests > 4) {
            return {
              model: "guided-demo",
              finishReason: "stop",
              message: {
                role: "assistant",
                content:
                  "The Orchard can seat parties of one to four. Please choose a smaller party size.",
              },
            };
          }
          if (
            (requestedTime && requestedTime !== selection.slot) ||
            (guests !== undefined && guests !== selection.guests)
          ) {
            return {
              model: "guided-demo",
              finishReason: "stop",
              message: {
                role: "assistant",
                content: `The form is set to ${selection.slot} for ${selection.guests} guests. Update the reservation controls to match your request, then ask me again.`,
              },
            };
          }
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
              ? `I can offer ${parsed.join(", ")}. Which time suits you?`
              : "There are no open dinner times right now.";
          const data = recordOf(parsed);
          if (result.name === "check_availability" && !Array.isArray(parsed))
            content =
              Array.isArray(data.available) && data.available.length
                ? `I can offer ${data.available.join(", ")}. Which time suits you?`
                : "There are no open dinner times right now.";
          else if (result.name === "restaurant_information")
            content = `${String(data.name ?? "The Orchard")} is at ${String(data.address ?? "118 Orchard Street")}. We have window seating for parties of one to four.`;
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
              ? `Your reservation is ${found.active ? "confirmed" : "cancelled"} for ${String(found.slot)}. Your receipt is ${String(found.receipt)}.`
              : "I couldn't find that reservation in this session.";
          } else if (result.name === "cancel_reservation")
            content =
              data.outcome === "cancelled"
                ? `Your reservation is cancelled. The table is available again.`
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

export function parseGuidedRequest(message: string): Partial<Selection> {
  const meridiem = message.match(
    /\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)(?![a-z])/i,
  );
  const clock = meridiem
    ? undefined
    : message.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  let slot: string | undefined;
  if (meridiem) {
    let hour = Number(meridiem[1]);
    const isPm = meridiem[3]!.toLowerCase().startsWith("p");
    if (isPm && hour < 12) hour += 12;
    if (!isPm && hour === 12) hour = 0;
    slot = `${String(hour).padStart(2, "0")}:${meridiem[2] ?? "00"}`;
  } else if (clock) {
    slot = `${clock[1]!.padStart(2, "0")}:${clock[2]}`;
  }

  const party = message.match(
    /\bfor\s+(one|two|three|four|[1-9]\d*)(?!:\d{2}\b)\b/i,
  )?.[1];
  const partySizes: Record<string, number> = {
    one: 1,
    two: 2,
    three: 3,
    four: 4,
  };
  return {
    ...(slot ? { slot } : {}),
    ...(party ? { guests: partySizes[party.toLowerCase()] ?? Number(party) } : {}),
  };
}

export function trimConversationHistory(
  messages: ChatMessage[],
  maxMessages = 38,
): ChatMessage[] {
  const system = messages.find((message) => message.role === "system");
  const entries = messages.filter((message) => message.role !== "system");
  if (entries.length <= maxMessages)
    return system ? [system, ...entries] : entries;

  const turns: ChatMessage[][] = [];
  let turn: ChatMessage[] = [];
  for (const message of entries) {
    if (message.role === "user" && turn.length) {
      turns.push(turn);
      turn = [];
    }
    turn.push(message);
  }
  if (turn.length) turns.push(turn);

  const kept: ChatMessage[][] = [];
  let count = 0;
  for (const current of turns.reverse()) {
    if (kept.length && count + current.length > maxMessages) break;
    kept.push(current);
    count += current.length;
  }
  const recent = kept.reverse().flat();
  return system ? [system, ...recent] : recent;
}

export const assistantInstructions =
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
          { role: "system", content: assistantInstructions },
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
