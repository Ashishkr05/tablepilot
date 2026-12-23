import {
  AiConnect,
  answeringState,
  type ChatMessage,
  type ProviderSession,
  type ToolResultPart,
  type WebAccountId,
} from "@tensorpass/aiconnect";
import {
  assistantInstructions,
  run,
  scripted,
  trimConversationHistory,
  type ApprovalAction,
  type Scenario,
} from "./assistant.ts";
import { slots, quota, type Snapshot, type Selection } from "./domain.ts";

const el = (id: string) => document.getElementById(id)!;
const button = (id: string) => el(id) as HTMLButtonElement;
const select = (id: string) => el(id) as HTMLSelectElement;
const dialog = document.querySelector("dialog")!;
const prompt = el("prompt") as HTMLTextAreaElement;
const operationKey = "tp-operation-v3";
const modeKey = "tablepilot-assistant-mode-v1";

function preferredMode(): "script" | "live" {
  try {
    return localStorage.getItem(modeKey) === "live" ? "live" : "script";
  } catch {
    return "script";
  }
}

type Operation = {
  intent: string;
  generation?: string;
  state: "pending" | "unknown" | "confirmed" | "rejected" | "cancelled";
  receipt?: string;
};
type TimelineEntry = { title: string; detail: string; at: number };
type ReserveResult = {
  outcome: string;
  receipt?: string;
  trace?: string;
  message?: string;
};
type MessageContent = ChatMessage["content"] | ToolResultPart[];

function contentText(content: MessageContent): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

function loadOperation(): Operation | undefined {
  const saved = sessionStorage.getItem(operationKey);
  if (saved) {
    try {
      const parsed: unknown = JSON.parse(saved);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "intent" in parsed &&
        typeof parsed.intent === "string" &&
        "state" in parsed &&
        ["pending", "unknown", "confirmed", "rejected", "cancelled"].includes(
          String(parsed.state),
        )
      )
        return parsed as Operation;
    } catch {
      sessionStorage.removeItem(operationKey);
    }
  }
  const legacy = sessionStorage.getItem("tp-intent-v2");
  return legacy ? { intent: legacy, state: "unknown" } : undefined;
}

let operation = loadOperation();
let slot = "19:00";
let busy = false;
let client: AiConnect | undefined;
let connectionAttempt = 0;
let controller: AbortController | undefined;
let snapshot: Snapshot;
let stale = false;
let conversation: ChatMessage[] = [];
let timeline: TimelineEntry[] = [];
const seenTraces = new Set<string>();

class Rejected extends Error {
  readonly status: number;
  readonly outcome?: string;
  constructor(message: string, status: number, outcome?: string) {
    super(message);
    this.status = status;
    this.outcome = outcome;
  }
}

const reservationOutcomes = new Set([
  "occupied",
  "quota exhausted",
  "expired",
]);

function note(message: string) {
  el("note").textContent = message;
  if (
    message.startsWith("Guided demo") &&
    (operation?.state === "unknown" || operation?.state === "pending")
  )
    el("note").textContent =
      "A previous reservation is unresolved. Check status or retry the same intent before starting another booking.";
}

function addTimeline(title: string, detail: string) {
  timeline.unshift({ title, detail, at: Date.now() });
  timeline = timeline.slice(0, 12);
  renderTimeline();
}

function saveOperation(next: Operation | undefined) {
  operation = next;
  if (next) sessionStorage.setItem(operationKey, JSON.stringify(next));
  else sessionStorage.removeItem(operationKey);
  sessionStorage.removeItem("tp-intent-v2");
  controls();
}

async function post<T>(path: string, data: object = {}): Promise<T> {
  const response = await fetch("/" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-TablePilot": "1" },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(8000),
  });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("The server reply was interrupted.");
  }
  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload)
  ) {
    if (response.ok) throw new Error("The server returned an unreadable response.");
    throw new Rejected("Request rejected", response.status);
  }
  const result = payload as Record<string, unknown>;
  if (!response.ok) {
    const outcome =
      typeof result.outcome === "string" && reservationOutcomes.has(result.outcome)
        ? result.outcome
        : undefined;
    throw new Rejected(
      typeof result.error === "string" ? result.error : "Request rejected",
      response.status,
      outcome,
    );
  }
  return result as T;
}

function controls() {
  for (const id of ["reset", "book", "check", "mode", "guests", "drop"])
    if (document.getElementById(id)) button(id).disabled = busy;
  button("retry").disabled = busy || !operation;
  const message = prompt.value.trim();
  const unresolved =
    operation?.state === "pending" || operation?.state === "unknown";
  const directReservationReady =
    !!snapshot &&
    !!slot &&
    snapshot.available.includes(slot) &&
    snapshot.units < quota &&
    !unresolved;
  button("book").disabled = busy || (!message && !directReservationReady);
  const guests = select("guests").value;
  el("bookLabel").textContent = message
    ? "Ask the host"
    : slot
      ? `Reserve for ${guests} at ${slot}`
      : "Choose a time";
  button("book").setAttribute(
    "aria-label",
    message
      ? "Ask the reservation assistant"
      : `Reserve for ${guests} at ${slot || "a selected time"}`,
  );
  for (const b of document.querySelectorAll<HTMLButtonElement>("#slots button"))
    b.disabled = busy || !snapshot.available.includes(b.innerText);
  for (const b of document.querySelectorAll<HTMLButtonElement>(
    "#receipts button",
  ))
    b.disabled = busy;
  button("stop").disabled = !controller;
}

async function task(work: () => Promise<void>) {
  if (busy) return;
  busy = true;
  controls();
  try {
    await work();
  } catch (error) {
    note(
      error instanceof Rejected
        ? error.message
        : error instanceof Error
          ? error.message
          : "The request could not be completed.",
    );
  } finally {
    busy = false;
    controls();
  }
}

function confirmAction(
  title: string,
  details: string,
  signal?: AbortSignal,
) {
  el("action").textContent = title;
  el("details").textContent = details;
  dialog.returnValue = "";
  dialog.showModal();
  dialog.querySelector<HTMLButtonElement>(".dialog-decline")?.focus();
  return new Promise<boolean>((resolve) => {
    const abort = () => {
      if (dialog.open) dialog.close("decline");
    };
    dialog.addEventListener(
      "close",
      () => {
        signal?.removeEventListener("abort", abort);
        resolve(dialog.returnValue === "approve");
      },
      { once: true },
    );
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

function row(title: string, subtitle: string) {
  const div = document.createElement("div");
  const code = document.createElement("code");
  div.className = "entry";
  code.textContent = subtitle;
  div.append(title, code);
  return div;
}

function renderTimeline() {
  const list = el("timeline");
  list.replaceChildren();
  const entries = [...timeline];
  for (const event of snapshot?.events ?? []) {
    const trace = String(event.trace);
    if (seenTraces.has(trace)) continue;
    entries.push({
      title: `Server decision · ${event.outcome}`,
      detail: `${Number(event.ms).toFixed(2)} ms · trace ${trace}`,
      at: Number(event.at),
    });
    seenTraces.add(trace);
  }
  entries.sort((a, b) => a.at - b.at);
  if (!entries.length) {
    const empty = document.createElement("li");
    empty.className = "lifecycle-empty";
    empty.textContent = "Operation events appear as you use the assistant.";
    list.append(empty);
    return;
  }
  for (const entry of entries.slice(-12)) {
    const item = document.createElement("li");
    const marker = document.createElement("span");
    const copy = document.createElement("span");
    const title = document.createElement("strong");
    const detail = document.createElement("span");
    const time = document.createElement("time");
    marker.className = "timeline-marker";
    marker.textContent = "·";
    copy.className = "timeline-copy";
    title.textContent = entry.title;
    detail.textContent = entry.detail;
    time.className = "timeline-time";
    time.dateTime = new Date(entry.at).toISOString();
    time.textContent = new Date(entry.at).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    copy.append(title, detail);
    item.append(marker, copy, time);
    list.append(item);
  }
}

function renderConversation() {
  const target = el("conversation");
  target.replaceChildren();
  const entries = conversation.filter(
    (message) =>
      (message.role === "assistant" || message.role === "user") &&
      contentText(message.content).trim(),
  );
  if (!entries.length) {
    const welcome = document.createElement("p");
    welcome.className = "chat-line assistant-line";
    welcome.textContent =
      "Good evening. I can check our open times, tell you about the restaurant, or help reserve your table.";
    target.append(welcome);
    return;
  }
  for (const message of entries) {
    const line = document.createElement("p");
    line.className = `chat-line ${message.role}-line`;
    line.textContent = contentText(message.content);
    target.append(line);
  }
}

function clearConversation() {
  conversation = [];
  renderConversation();
}

function rememberConversation(
  priorHistory: ChatMessage[],
  input: string,
  additions: ChatMessage[],
) {
  const instructions =
    priorHistory.find((message) => message.role === "system") ??
    ({ role: "system", content: assistantInstructions } satisfies ChatMessage);
  const turns = [
    ...priorHistory.filter((message) => message.role !== "system"),
    { role: "user", content: input } satisfies ChatMessage,
    ...additions.filter((message) => message.role !== "system"),
  ];
  conversation = trimConversationHistory([instructions, ...turns]);
}

function render(data: Snapshot) {
  snapshot = data;
  el("failure").hidden = !data.faults;
  if (!data.available.includes(slot)) slot = "";
  el("slots").replaceChildren(
    ...slots.map((time) => {
      const choice = document.createElement("button");
      choice.type = "button";
      choice.textContent = time;
      choice.setAttribute("aria-pressed", String(slot === time));
      choice.setAttribute(
        "aria-label",
        `${time}, ${data.available.includes(time) ? "available" : "unavailable"}`,
      );
      choice.onclick = () => {
        slot = time;
        render(data);
      };
      return choice;
    }),
  );
  const active = data.bookings.filter((booking) => booking.active).length;
  const unresolved =
    operation?.state === "pending" || operation?.state === "unknown";
  const confirmedReceipt =
    operation?.state === "confirmed" && operation.receipt;
  el("state").textContent = unresolved
    ? "Outcome unknown"
    : active || confirmedReceipt
      ? "Reservation confirmed"
      : data.attempts
        ? "No active reservations"
        : "Ready to plan your evening";
  el("hint").textContent = stale
    ? "Dashboard may be stale. Check status to refresh."
    : unresolved && active
      ? `${active} earlier reservation${active === 1 ? " is" : "s are"} confirmed. The latest request still needs reconciliation.`
      : "Your booking record is read directly from the reservation service.";
  el("quota").textContent = `${quota - data.units} of ${quota} units left`;
  el("quotaTrack").style.width =
    `${Math.min(100, (data.units / quota) * 100)}%`;
  for (const [name, value] of Object.entries({
    active,
    units: data.units,
    attempts: data.attempts,
    replays: data.replays,
  }))
    el(name).textContent = String(value);
  el("receipts").replaceChildren(
    ...data.bookings.map((booking) => {
      const item = row(
        `${booking.slot} · ${booking.guests} ${booking.guests === 1 ? "guest" : "guests"}`,
        booking.receipt.slice(0, 8),
      );
      item.title = `Receipt ${booking.receipt}`;
      item.setAttribute(
        "aria-label",
        `${booking.slot}, ${booking.guests} guests, receipt ${booking.receipt}, ${booking.active ? "active" : "cancelled"}`,
      );
      if (booking.active) {
        const cancel = document.createElement("button");
        cancel.type = "button";
        cancel.textContent = "Ask to cancel";
        cancel.onclick = () =>
          task(() =>
            startAssistant(
              `Please cancel my reservation for ${booking.slot}.`,
              "cancel",
              booking.receipt,
            ),
          );
        item.append(cancel);
      } else item.append("Cancelled");
      return item;
    }),
  );
  if (!data.bookings.length) {
    const empty = document.createElement("p");
    empty.className = "empty-record";
    empty.textContent = "No reservations yet. Choose a time to get started.";
    el("receipts").append(empty);
  }
  el("events").replaceChildren(
    ...data.events.map((event) => {
      const line = document.createElement("div");
      const at = document.createElement("span");
      const duration = document.createElement("span");
      const trace = document.createElement("code");
      line.className = "event-row";
      line.append(event.outcome);
      at.textContent = new Date(event.at).toLocaleTimeString();
      duration.textContent = `${Number(event.ms).toFixed(2)} ms`;
      trace.textContent = event.trace;
      trace.title = event.trace;
      line.append(at, duration, trace);
      return line;
    }),
  );
  if (!data.events.length) {
    const empty = document.createElement("p");
    empty.className = "lifecycle-empty";
    empty.textContent = "No reservation decisions have been recorded.";
    el("events").append(empty);
  }
  renderTimeline();
  controls();
}

async function refresh() {
  let data: Snapshot;
  try {
    data = await post<Snapshot>("status");
  } catch (error) {
    stale = true;
    render(snapshot);
    throw error;
  }
  stale = false;
  if (operation?.generation && data.generation !== operation.generation) {
    saveOperation(undefined);
    addTimeline(
      "Sandbox changed",
      "Saved operation belongs to a different session.",
    );
  } else if (operation) {
    operation.generation ??= data.generation;
    const booking = data.bookings.find(
      (item) => item.intent === operation?.intent,
    );
    if (booking) {
      operation.state = booking.active ? "confirmed" : "cancelled";
      operation.receipt = booking.receipt;
      saveOperation(operation);
    } else if (operation.state === "pending") {
      operation.state = "unknown";
      saveOperation(operation);
    }
  }
  render(data);
}

async function handleReservationFailure(
  error: unknown,
  current: Operation,
): Promise<ReserveResult> {
  const status = error instanceof Rejected ? error.status : 0;
  const outcome = error instanceof Rejected ? error.outcome : undefined;
  const reason = error instanceof Error ? error.message : "Request failed.";

  if (status === 429) {
    current.state = "pending";
    saveOperation(current);
    stale = true;
    render(snapshot);
    addTimeline("Write deferred", "Rate limit returned; operation was not automatically retried.");
    return {
      outcome: "rate_limited",
      message: `${reason} Retry the same approved intent after the wait.`,
    };
  }

  if (
    status === 401 ||
    status === 403 ||
    (status === 409 && reason.startsWith("Sandbox changed"))
  ) {
    saveOperation(undefined);
    stale = true;
    try {
      await refresh();
    } catch {
      stale = true;
    }
    addTimeline("Write rejected", "Session, approval, or sandbox authority is no longer valid.");
    return {
      outcome: status === 409 ? "sandbox_changed" : "session_unavailable",
      message:
        status === 409
          ? "The sandbox changed, so the old approval cannot be used. Review the current reservation record."
          : "This approval belongs to an expired or replaced sandbox. Start a new sandbox to continue.",
    };
  }

  const terminal =
    outcome === "occupied" ||
    outcome === "quota exhausted" ||
    outcome === "expired" ||
    status === 410 ||
    (status >= 400 && status < 500);
  if (terminal) {
    saveOperation(undefined);
    try {
      await refresh();
    } catch {
      stale = true;
    }
    const decision =
      outcome ?? (status === 410 ? "expired" : "rejected");
    const remaining =
      outcome === "quota exhausted"
        ? 0
        : Math.max(0, quota - snapshot.units);
    const message =
      decision === "occupied"
        ? "That time was just taken in this sandbox. Choose another available time and request approval again."
        : decision === "quota exhausted"
          ? `This sandbox has no booking units left (${remaining} remaining). You can still ask read-only questions.`
          : decision === "expired"
            ? "That approval expired before a reservation was committed. Choose a time and request approval again."
            : `The reservation was rejected: ${reason}`;
    addTimeline("Reservation rejected", decision);
    return {
      outcome: decision,
      message: stale
        ? `${message} The dashboard may be stale; check status to refresh.`
        : message,
    };
  }

  current.state = "unknown";
  saveOperation(current);
  stale = true;
  render(snapshot);
  addTimeline(
    "Reply interrupted",
    "No receipt arrived. Server outcome is not yet confirmed in this view.",
  );
  return {
    outcome: "unknown",
    message: "Reservation outcome unknown. Check status or retry the same intent.",
  };
}

async function commit(): Promise<ReserveResult> {
  if (!operation) return { outcome: "not_started" };
  const current = operation;
  current.state = "pending";
  saveOperation(current);
  let result: ReserveResult;
  try {
    result = await post<ReserveResult>("reserve", {
      intent: current.intent,
      expectedGeneration: current.generation,
      drop: (el("drop") as HTMLInputElement).checked,
    });
  } catch (error) {
    return handleReservationFailure(error, current);
  }

  current.state =
    result.outcome === "created" || result.outcome === "replayed"
      ? "confirmed"
      : result.outcome === "cancelled"
        ? "cancelled"
        : "rejected";
  current.receipt = result.receipt ?? current.receipt;
  saveOperation(current);
  addTimeline(
    result.outcome === "replayed"
      ? "Original receipt returned"
      : result.outcome === "created"
        ? "Reservation confirmed"
        : "Reservation decision",
    result.receipt ? `Receipt ${result.receipt}` : result.outcome,
  );
  try {
    await refresh();
    if (operation?.intent !== current.intent) {
      note(
        "Sandbox changed while the operation was completing. Check the current session record.",
      );
      return result;
    }
    if (current.receipt)
      el("hint").textContent =
        `Receipt: ${current.receipt} | ${quota - snapshot.units} units left`;
    note(
      result.outcome === "replayed"
        ? "Same receipt returned. No additional usage."
        : result.outcome === "created"
          ? "Reservation confirmed."
          : `Server decision: ${result.outcome}.`,
    );
  } catch {
    stale = true;
    render(snapshot);
    if (current.receipt)
      el("hint").textContent =
        `Receipt: ${current.receipt} | dashboard may be stale`;
    note(
      `${result.outcome === "replayed" ? "Same receipt returned. No additional usage." : result.outcome === "created" ? "Reservation confirmed." : `Server decision: ${result.outcome}.`} Status refresh failed; use Check status to refresh.`,
    );
  }
  return result;
}

async function cancelReservation(
  receipt: string,
  expectedGeneration: string | undefined,
) {
  const result = await post<{ outcome: string }>("cancel", {
    receipt,
    expectedGeneration,
  });
  if (operation?.receipt === receipt) {
    operation.state = "cancelled";
    saveOperation(operation);
  }
  const cancelled = snapshot.bookings.find((item) => item.receipt === receipt);
  if (cancelled) {
    cancelled.active = 0;
    if (!snapshot.available.includes(cancelled.slot))
      snapshot.available.push(cancelled.slot);
  }
  addTimeline("Cancellation confirmed", `Receipt ${receipt}`);
  try {
    await refresh();
    note(
      "Cancellation confirmed. The table is available again; its usage unit remains recorded.",
    );
  } catch {
    stale = true;
    render(snapshot);
    note(
      "Cancellation confirmed. Status refresh failed; the dashboard may be stale.",
    );
  }
  return { ...result, receipt };
}

function renderAccounts() {
  const host = el("accounts");
  host.replaceChildren();
  if (!client) return;
  const signingIn = client.state.status === "signingIn";
  for (const account of client.webAccounts) {
    const signIn = document.createElement("button");
    signIn.type = "button";
    signIn.textContent =
      account === "openrouter"
        ? "Sign in with OpenRouter"
        : "Sign in with TensorPass";
    signIn.disabled = signingIn;
    signIn.onclick = () =>
      task(async () => {
        const current = wallet();
        const attempt = ++connectionAttempt;
        clearConversation();
        note(`Waiting for ${account === "openrouter" ? "OpenRouter" : "TensorPass"} authorization…`);
        try {
          await current.signIn(account as WebAccountId);
          if (attempt !== connectionAttempt) return;
          const state = await current.settledState();
          if (attempt !== connectionAttempt) return;
          updateConnection();
          if (state.status === "connected") {
            note(
              `Connected to ${state.providerName}. You can now ask the assistant a question.`,
            );
          } else if (state.status === "noWallet" && state.signInFailure) {
            const result = {
              declined: "was declined",
              expired: "timed out",
              failed: "failed during provider authorization",
            }[state.signInFailure.reason];
            note(`${state.signInFailure.account} sign-in ${result}. No provider session was established.`);
          } else if (state.status === "noWallet") {
            note("Sign-in ended without connecting an account. You can try again or use Guided demo.");
          } else if (state.status === "error") {
            note(`AI Connect could not connect: ${state.message}`);
          } else {
            note("AI Connect did not establish a provider session. Try again or use Guided demo.");
          }
        } catch (error) {
          if (attempt !== connectionAttempt) return;
          updateConnection();
          note(
            error instanceof Error
              ? error.message
              : "AI Connect sign-in did not complete.",
          );
        }
      });
    host.append(signIn);
  }
}

function updateConnection() {
  if (!client) return;
  const state = client.state;
  const connection = el("connectionStatus");
  if (state.status === "connected") {
    connection.textContent = `Connected to ${state.providerName}${state.model ? ` · ${state.model}` : ""}.`;
    button("connect").textContent = state.account
      ? "Sign out of web account"
      : "Disconnect AI Wallet";
  } else if (state.status === "noWallet") {
    connection.textContent = state.free?.session
      ? `TensorPass free answers available · ${state.free.left ?? "limited"} remaining.`
      : state.free?.ended
        ? "Free answers are not currently available."
        : "No AI Wallet detected. Sign in with OpenRouter below, or use Guided demo.";
    button("connect").textContent = "Check AI Wallet connection";
  } else if (state.status === "signingIn") {
    connection.textContent = `Signing in to ${state.account}…`;
    button("connect").textContent = "Cancel sign-in";
  } else if (state.status === "error") {
    connection.textContent = state.message;
    button("connect").textContent = "Try connection again";
  } else if (state.status === "disconnected") {
    connection.textContent =
      "AI Wallet is not connected. You can sign in with OpenRouter below.";
    button("connect").textContent = "Connect AI Wallet";
  } else {
    connection.textContent =
      state.status === "connecting"
        ? "Waiting for AI Wallet…"
        : "Checking available connections…";
    button("connect").textContent = "Connect AI Wallet";
  }
  renderAccounts();
}

function wallet() {
  if (!client) {
    client = new AiConnect({
      siteKey: snapshot.siteKey,
      signInCallback: new URL("/signin-callback.html", location.href).href,
    });
    updateConnection();
    client.subscribe(updateConnection);
  }
  updateConnection();
  return client;
}

async function assistantSession(
  signal: AbortSignal,
): Promise<{ session: ProviderSession; name: string }> {
  const connected = answeringState(await wallet().settledState(signal));
  if (!connected)
    throw Error(
      "No AI Connect answer source is available. Use the guided demo, sign in with OpenRouter, or configure a public site key for free answers.",
    );
  return {
    session: connected.session,
    name: `${connected.providerName}${connected.model ? ` · ${connected.model}` : ""}`,
  };
}

function scenarioFor(message: string): Scenario {
  const text = message.toLowerCase();
  if (/cancel|release|remove my booking/.test(text)) return "cancel";
  if (
    /my reservation|my booking|receipt|did you book|booking status|reservation status/.test(
      text,
    )
  )
    return "status";
  if (
    /restaurant|about the orchard|address|hours|menu|food|where are you/.test(
      text,
    )
  )
    return "restaurant";
  if (/available|availability|open time|what times|which times/.test(text))
    return "availability";
  return "book";
}

async function startAssistant(
  message: string,
  scenario?: Scenario,
  receipt?: string,
) {
  const details = { slot, guests: Number(select("guests").value) };
  const expectedGeneration = snapshot.generation;
  const live = select("mode").value === "live";
  const selectedScenario = scenario ?? scenarioFor(message);
  const input =
    message.trim() ||
    `Please reserve a table at ${slot} for ${details.guests}.`;
  if (
    selectedScenario === "book" &&
    operation &&
    ["pending", "unknown"].includes(operation.state)
  ) {
    note(
      "An earlier reservation is unresolved. Check status or retry its original intent before making a new booking.",
    );
    return;
  }
  const activeReceipt =
    receipt ?? snapshot.bookings.find((booking) => booking.active)?.receipt;
  let businessOutcome: string | undefined;
  let businessMessage: string | undefined;
  let mutationMessage: string | undefined;
  let approvalDeclined = false;
  const reservationBlock = (selection: Selection) => {
    if (!expectedGeneration || snapshot.generation !== expectedGeneration)
      return "Sandbox changed. Review the current sandbox before approving a reservation.";
    if (operation?.state === "pending" || operation?.state === "unknown")
      return "An earlier reservation is unresolved. Check its status or retry that intent first.";
    if (!snapshot.available.includes(selection.slot))
      return "That time is no longer available. Choose another time.";
    if (snapshot.units >= quota)
      return "This sandbox has no booking units left.";
    return undefined;
  };
  controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(90000),
  ]);
  const streamed = document.createElement("p");
  streamed.className = "chat-line assistant-line";
  let streamedText = "";
  const transcript = el("conversation");
  const priorHistory = conversation;
  if (!priorHistory.length) transcript.replaceChildren();
  if (input) {
    const userLine = document.createElement("p");
    userLine.className = "chat-line user-line";
    userLine.textContent = input;
    transcript.append(userLine);
  }
  transcript.append(streamed);
  el("stop").hidden = false;
  button("book").disabled = true;
  prompt.value = "";
  addTimeline(
    "Conversation started",
    live
      ? "AI Connect provider session selected."
      : "Guided deterministic provider selected.",
  );
  try {
    let session: ProviderSession;
    let providerName: string;
    if (live) {
      const selectedProvider = await assistantSession(signal);
      session = selectedProvider.session;
      providerName = selectedProvider.name;
      el("modeDescription").textContent = `Live AI Connect · ${providerName}`;
    } else {
      session = scripted(details, selectedScenario, activeReceipt);
      providerName = "Guided deterministic provider";
      el("modeDescription").textContent =
        "Guided demo · no account or extension needed";
    }
    const next = await run(
      session,
      input,
      {
        signal,
        text: (delta) => {
          streamedText += delta;
          streamed.textContent = streamedText;
        },
        onToolCall: (call) => addTimeline("Tool requested", call.name),
        onToolResult: (call, result) => {
          addTimeline(
            "Tool returned",
            `${call.name} · ${result.slice(0, 125)}`,
          );
        },
        available: async () => {
          await refresh();
          return snapshot.available;
        },
        restaurant: async () => ({
          name: "The Orchard",
          address: "118 Orchard Street, Lower East Side, New York",
          service: "Dinner, 18:00–20:30",
          seating: "Window tables, one to four guests",
        }),
        status: async (requestedReceipt) => {
          await refresh();
          const booking = requestedReceipt
            ? snapshot.bookings.find(
                (item) => item.receipt === requestedReceipt,
              )
            : snapshot.bookings.find((item) => item.active);
          return booking
            ? {
                found: true,
                receipt: booking.receipt,
                slot: booking.slot,
                guests: booking.guests,
                active: booking.active,
              }
            : { found: false, receipt: requestedReceipt };
        },
        approve: async (action: ApprovalAction) => {
          if (!expectedGeneration || snapshot.generation !== expectedGeneration) {
            mutationMessage =
              "Sandbox changed. Review the current sandbox before approving this action.";
            addTimeline("Approval skipped", mutationMessage);
            return false;
          }
          if (action.kind === "reservation") {
            mutationMessage = reservationBlock(action.selection);
            if (mutationMessage) {
              addTimeline("Reservation approval skipped", mutationMessage);
              return false;
            }
          }
          const approved =
            action.kind === "reservation"
              ? await confirmAction(
                  `Reserve ${action.selection.slot}?`,
                  `${action.selection.guests} ${action.selection.guests === 1 ? "guest" : "guests"} · Window seating · One booking unit`,
                  signal,
                )
              : await confirmAction(
                  "Cancel this reservation?",
                  `Receipt ${action.receipt}. The table will be released; its usage unit remains recorded.`,
                  signal,
                );
          if (approved)
            addTimeline(
              "Human approval recorded",
              action.kind === "reservation"
                ? `${action.selection.slot} · ${action.selection.guests} guests`
                : `Cancellation · ${action.receipt}`,
            );
          else if (!mutationMessage) {
            approvalDeclined = true;
            addTimeline("Human approval declined", action.kind);
          }
          return approved;
        },
        reserve: async (selection) => {
          mutationMessage = reservationBlock(selection);
          if (mutationMessage) {
            addTimeline("Reservation not submitted", mutationMessage);
            return { outcome: "blocked" };
          }
          let approval: { intent: string };
          try {
            approval = await post<{ intent: string }>("approve", {
              ...selection,
              expectedGeneration,
            });
          } catch (error) {
            if (error instanceof Rejected && error.status === 409) {
              mutationMessage = error.message;
              addTimeline("Reservation not submitted", mutationMessage);
              try {
                await refresh();
              } catch {
                // The approval rejection is still authoritative.
              }
              return { outcome: "blocked" };
            }
            throw error;
          }
          saveOperation({
            intent: approval.intent,
            generation: expectedGeneration,
            state: "pending",
          });
          addTimeline(
            "Server intent issued",
            `${selection.slot} · ${selection.guests} guests · ${approval.intent}`,
          );
          const result = await commit();
          businessOutcome = result.outcome;
          businessMessage = result.message;
          return result;
        },
        cancel: async (cancelReceipt) => {
          const result = await cancelReservation(
            cancelReceipt,
            expectedGeneration,
          );
          businessOutcome = result.outcome;
          return result;
        },
      },
      priorHistory,
    );
    rememberConversation(priorHistory, input, next);
    if (!streamedText) {
      const reply = next
        .filter((entry) => entry.role === "assistant")
        .map((entry) => contentText(entry.content))
        .filter((text) => text.trim())
        .at(-1);
      if (reply) streamed.textContent = reply;
      else streamed.remove();
    }
    if (mutationMessage)
      note(mutationMessage);
    else if (businessMessage)
      note(businessMessage);
    else if (businessOutcome === "sandbox_changed")
      note(
        "Sandbox changed. The reservation was not submitted. Review the current sandbox before trying again.",
      );
    else if (businessOutcome === "unknown")
      note(
        "Reservation outcome unknown. Check status before deciding to retry.",
      );
    else if (stale && businessOutcome)
      note(
        `${businessOutcome === "replayed" ? "Same receipt returned. No additional usage." : businessOutcome === "created" ? "Reservation confirmed by the server. One usage unit recorded." : businessOutcome === "cancelled" ? "Cancellation confirmed by the server. Its usage unit remains recorded." : `Server decision: ${businessOutcome}.`} Status refresh failed; use Check status to refresh.`,
      );
    else if (businessOutcome === "replayed")
      note("Same receipt returned. No additional usage.");
    else if (businessOutcome === "created")
      note("Reservation confirmed by the server. One usage unit recorded.");
    else if (businessOutcome === "cancelled")
      note(
        "Cancellation confirmed by the server. Its usage unit remains recorded.",
      );
    else if (businessOutcome)
      note(
        `Server decision: ${businessOutcome}. Check the reservation record for details.`,
      );
    else if (approvalDeclined)
      note("Approval declined. No reservation or cancellation was submitted.");
    else
      note(
        `${providerName} · conversation complete. Server booking records remain authoritative.`,
      );
  } catch (error) {
    rememberConversation(
      conversation,
      input,
      streamedText ? [{ role: "assistant", content: streamedText }] : [],
    );
    if (!streamedText) streamed.remove();
    if (controller.signal.aborted) {
      note(
        "Assistant stopped. A submitted reservation may still complete; check status before retrying.",
      );
      addTimeline(
        "Conversation stopped",
        "Tool writes already submitted are not undone by stopping the model.",
      );
    } else {
      note(
        error instanceof Error
          ? error.message
          : "AI Connect could not complete the conversation.",
      );
      addTimeline(
        "Provider or conversation error",
        error instanceof Error ? error.message : "Unknown error",
      );
    }
  } finally {
    controller = undefined;
    el("stop").hidden = true;
    controls();
  }
}

function setView(view: "reserve" | "lab") {
  const reservation = view === "reserve";
  el("reserveView").hidden = !reservation;
  el("labView").hidden = reservation;
  button("tabReserve").classList.toggle("active", reservation);
  button("tabReliability").classList.toggle("active", !reservation);
  button("tabReserve").setAttribute(
    "aria-current",
    reservation ? "page" : "false",
  );
  button("tabReliability").setAttribute(
    "aria-current",
    reservation ? "false" : "page",
  );
  if (!reservation) renderTimeline();
  history.replaceState(null, "", reservation ? "#reserve" : "#reliability");
}

button("tabReserve").onclick = () => setView("reserve");
button("tabReliability").onclick = () => setView("lab");
button("backToReserve").onclick = () => setView("reserve");

select("mode").onchange = () => {
  const live = select("mode").value === "live";
  clearConversation();
  try {
    localStorage.setItem(modeKey, live ? "live" : "script");
  } catch {
    // The mode still works for this page if storage is unavailable.
  }
  el("wallet").hidden = !live;
  el("modeDescription").textContent = live
    ? "AI Connect · extension-free options available"
    : "Guided demo · no account or extension needed";
  if (live) wallet();
};

button("connect").onclick = () => {
  const current = wallet();
  if (current.state.status === "signingIn") {
    connectionAttempt++;
    current.cancelSignIn();
    updateConnection();
    note("OpenRouter sign-in cancelled. You can try again or use Guided demo.");
    return;
  }
  void task(async () => {
    const state = current.state;
    if (state.status === "connected") {
      if (state.account) await current.signOut();
      else await current.disconnect();
    } else {
      clearConversation();
      await current.connect();
    }
    clearConversation();
    updateConnection();
  });
};

button("book").onclick = () =>
  task(async () => {
    const message =
      prompt.value.trim() ||
      `Please reserve a table at ${slot} for ${select("guests").value}.`;
    await startAssistant(message, scenarioFor(message));
  });

el("prompt").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    if (!busy) button("book").click();
  }
});
el("prompt").addEventListener("input", controls);

for (const quick of document.querySelectorAll<HTMLButtonElement>(
  "[data-prompt]",
))
  quick.onclick = () => {
    const scenario = quick.dataset.prompt as Scenario;
    const prompts: Record<Scenario, string> = {
      book: `Please reserve a table at ${slot} for ${select("guests").value}.`,
      availability: "What dinner times are available?",
      restaurant: "Tell me about The Orchard.",
      status: "What is the status of my reservation?",
      cancel: "Please cancel my reservation.",
    };
    prompt.value = prompts[scenario];
    controls();
    button("book").click();
  };

button("retry").onclick = () =>
  task(async () => {
    if (!operation) return;
    let result: ReserveResult;
    try {
      result = await post<ReserveResult>("reserve", {
        intent: operation.intent,
        expectedGeneration: operation.generation,
        drop: false,
      });
    } catch (error) {
      const failed = await handleReservationFailure(error, operation);
      note(failed.message ?? "The same intent could not be retried.");
      return;
    }
    operation.state =
      result.outcome === "created" || result.outcome === "replayed"
        ? "confirmed"
        : result.outcome === "cancelled"
          ? "cancelled"
          : "rejected";
    operation.receipt = result.receipt ?? operation.receipt;
    saveOperation(operation);
    addTimeline(
      "Same intent retried",
      `${result.outcome}${result.receipt ? ` · receipt ${result.receipt}` : ""}`,
    );
    try {
      await refresh();
      note(
        result.outcome === "replayed"
          ? "Same receipt returned. No additional usage."
          : `Server decision: ${result.outcome}.`,
      );
    } catch {
      stale = true;
      render(snapshot);
      if (operation?.receipt)
        el("hint").textContent =
          `Receipt: ${operation.receipt} | dashboard may be stale`;
      note(
        `${result.outcome === "replayed" ? "Same receipt returned. No additional usage." : `Server decision: ${result.outcome}.`} Status refresh failed; check status to reconcile.`,
      );
    }
  });

button("check").onclick = () =>
  task(async () => {
    try {
      await refresh();
      note(
        operation?.state === "unknown"
          ? "Status checked. The intent is not in the current server record; retry only this same intent to reconcile safely."
          : "Server record refreshed.",
      );
      addTimeline("Status reconciled", "Read-only session snapshot received.");
    } catch (error) {
      stale = true;
      render(snapshot);
      note(
        error instanceof Error
          ? `Status refresh failed: ${error.message}`
          : "Status refresh failed. The dashboard may be stale.",
      );
    }
  });

button("reset").onclick = () =>
  task(async () => {
    if (
      !(await confirmAction(
        "Start a new dinner service?",
        "This revokes the current session and clears its reservations from this local demo.",
      ))
    )
      return;
    await post("session", {
      reset: true,
      expectedGeneration: snapshot.generation,
    });
    saveOperation(undefined);
    conversation = [];
    renderConversation();
    timeline = [];
    seenTraces.clear();
    location.reload();
  });

button("stop").onclick = () => controller?.abort();
button("stopApproval").onclick = () => controller?.abort();

select("guests").onchange = () => controls();

void task(async () => {
  const data = await post<Snapshot>("session");
  snapshot = data;
  const mode = preferredMode();
  if (mode === "live") {
    select("mode").value = mode;
    el("wallet").hidden = false;
  }
  const clearedOperation = data.sessionCreated === true && !!operation;
  if (clearedOperation) {
    saveOperation(undefined);
    note(
      "Previous operation cleared because its session is no longer available.",
    );
  } else if (
    operation?.generation &&
    data.generation !== operation.generation
  ) {
    saveOperation(undefined);
    note(
      "Previous operation cleared because its sandbox was replaced or expired.",
    );
  } else if (operation) {
    operation.generation ??= data.generation;
    const booking = data.bookings.find(
      (item) => item.intent === operation?.intent,
    );
    if (booking) {
      operation.state = booking.active ? "confirmed" : "cancelled";
      operation.receipt = booking.receipt;
      saveOperation(operation);
    } else if (operation.state === "pending") {
      operation.state = "unknown";
      saveOperation(operation);
    }
  }
  render(data);
  if (!clearedOperation) note("Guided demo · scripted replies, SDK tools.");
  if (mode === "live") {
    wallet();
    if (!clearedOperation) {
      const state = client?.state;
      note(
        state?.status === "connected"
          ? `${state.providerName} is ready. Ask the assistant when you’re ready.`
          : "AI Connect is selected. Choose an answer source above.",
      );
    }
  }
  if (location.hash === "#reliability") setView("lab");
});
