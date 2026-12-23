import { AiConnect } from "@tensorpass/aiconnect";
import { run, scripted } from "./assistant.ts";
import { slots, quota, type Snapshot, type Selection } from "./domain.ts";
const el = (id: string) => document.getElementById(id)!;
const button = (id: string) => el(id) as HTMLButtonElement;
const select = (id: string) => el(id) as HTMLSelectElement;
const dialog = document.querySelector("dialog")!;
const prompt = el("prompt") as HTMLTextAreaElement;
const note = (message: string) => {
  el("note").textContent = message;
  if (
    message.startsWith("Scripted provider") &&
    (operation?.state === "unknown" || operation?.state === "pending")
  )
    el("note").textContent =
      "Previous reservation outcome is unresolved. Retry the same intent or check status before starting another booking.";
};
let slot = "19:00",
  busy = false;
let client: AiConnect | undefined, controller: AbortController | undefined;
const operationKey = "tp-operation-v3";
type Operation = {
  intent: string;
  generation?: string;
  state: "pending" | "unknown" | "confirmed" | "rejected" | "cancelled";
  receipt?: string;
};
function loadOperation(): Operation | undefined {
  const saved = sessionStorage.getItem(operationKey);
  if (saved) {
    try {
      const parsed = JSON.parse(saved) as Operation;
      if (typeof parsed.intent === "string" && parsed.intent.length > 0)
        return parsed;
    } catch {
      sessionStorage.removeItem(operationKey);
    }
  }
  const legacy = sessionStorage.getItem("tp-intent-v2");
  return legacy ? { intent: legacy, state: "unknown" } : undefined;
}
let operation = loadOperation();
let snapshot: Snapshot;
let stale = false;
class Rejected extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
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
  const result = await response.json();
  if (!response.ok)
    throw new Rejected(
      result.error ?? result.outcome ?? "Request rejected",
      response.status,
    );
  return result;
}
function controls() {
  for (const id of [
    "reset",
    "book",
    "retry",
    "check",
    "mode",
    "guests",
    "drop",
    "connect",
  ])
    button(id).disabled = busy;
  button("retry").disabled = busy || !operation;
  button("book").disabled =
    busy ||
    operation?.state === "pending" ||
    operation?.state === "unknown" ||
    !snapshot?.available.includes(slot) ||
    snapshot.units >= quota;
  for (const b of document.querySelectorAll<HTMLButtonElement>("#slots button"))
    b.disabled = busy || !snapshot.available.includes(b.innerText);
  for (const b of document.querySelectorAll<HTMLButtonElement>(
    "#receipts button",
  ))
    b.disabled = busy;
}
async function task(work: () => Promise<void>) {
  if (busy) return;
  busy = true;
  controls();
  try {
    await work();
  } catch (e) {
    note(
      e instanceof Rejected
        ? e.message
        : "Request interrupted. Check status before trying again.",
    );
  } finally {
    busy = false;
    controls();
  }
}
function confirmAction(title: string, details: string) {
  el("action").textContent = title;
  el("details").textContent = details;
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise<boolean>((resolve) =>
    dialog.addEventListener(
      "close",
      () => resolve(dialog.returnValue === "approve"),
      { once: true },
    ),
  );
}
function row(title: string, subtitle: string) {
  const div = document.createElement("div"),
    code = document.createElement("code");
  div.className = "entry";
  code.textContent = subtitle;
  div.append(title, code);
  return div;
}
function render(data: Snapshot) {
  snapshot = data;
  el("failure").hidden = !data.faults;
  if (!data.available.includes(slot)) slot = "";
  el("slots").replaceChildren(
    ...slots.map((time) => {
      const b = document.createElement("button");
      b.textContent = time;
      b.setAttribute("aria-pressed", String(slot === time));
      b.onclick = () => {
        slot = time;
        render(data);
      };
      return b;
    }),
  );
  const active = data.bookings.filter((b) => b.active).length;
  const unresolved =
    operation?.state === "pending" || operation?.state === "unknown";
  const confirmedReceipt =
    operation?.state === "confirmed" && operation.receipt;
  el("state").textContent = active
    ? "Booking confirmed"
    : confirmedReceipt
      ? "Booking confirmed"
      : unresolved
        ? "Outcome unknown"
        : data.attempts
          ? "No active bookings"
          : "Ready for service";
  el("hint").textContent =
    "Open slots · " + data.available.length + " of " + slots.length;
  el("quota").textContent = quota - data.units + " of " + quota + " units left";
  if (stale)
    el("hint").textContent +=
      ". Dashboard may be stale. Check status to refresh.";
  for (const [name, value] of Object.entries({
    active,
    units: data.units,
    attempts: data.attempts,
    replays: data.replays,
  }))
    el(name).textContent = String(value);
  el("receipts").replaceChildren(
    ...data.bookings.map((b) => {
      const item = row(
        b.slot + " · " + b.guests + (b.guests === 1 ? " guest" : " guests"),
        b.receipt.slice(0, 8),
      );
      item.title = b.receipt;
      if (b.active) {
        const cancel = document.createElement("button");
        cancel.textContent = "Cancel";
        cancel.onclick = () =>
          task(async () => {
            if (
              !(await confirmAction(
                "Cancel " + b.slot + "?",
                "The usage unit will remain recorded.",
              ))
            )
              return;
            await post("cancel", { receipt: b.receipt });
            snapshot = {
              ...snapshot,
              bookings: snapshot.bookings.map((booking) =>
                booking.receipt === b.receipt
                  ? { ...booking, active: 0 }
                  : booking,
              ),
              available: snapshot.available.includes(b.slot)
                ? snapshot.available
                : [...snapshot.available, b.slot].sort(),
            };
            if (operation?.receipt === b.receipt) {
              operation.state = "cancelled";
              saveOperation(operation);
            }
            render(snapshot);
            try {
              await refresh();
              note("Cancelled. Table released.");
            } catch {
              stale = true;
              render(snapshot);
              note(
                "Cancellation confirmed. Status refresh failed. Dashboard data may be stale; use Check status to refresh.",
              );
            }
          });
        item.append(cancel);
      } else item.append("Cancelled");
      return item;
    }),
  );
  if (!data.bookings.length)
    el("receipts").textContent = "Your booking reference will appear here.";
  el("events").replaceChildren(
    ...data.events.map((e) =>
      row(
        e.outcome,
        new Date(e.at).toLocaleTimeString() +
          " · " +
          e.ms.toFixed(2) +
          " ms · " +
          e.trace.slice(0, 8),
      ),
    ),
  );
  if (!data.events.length)
    el("events").textContent = "No reservation attempts yet.";
  controls();
}
async function refresh() {
  const data = await post<Snapshot>("status");
  snapshot = data;
  stale = false;
  if (
    operation &&
    operation.generation &&
    data.generation !== operation.generation
  ) {
    saveOperation(undefined);
    note("The previous operation belongs to a replaced or expired sandbox.");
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
async function commit(retry = false) {
  if (!operation) return "No reservation intent is available.";
  const current = operation;
  current.state = "pending";
  saveOperation(current);
  let result: { outcome: string; receipt?: string };
  try {
    result = await post<{ outcome: string; receipt?: string }>("reserve", {
      intent: current.intent,
      drop: !retry && (el("drop") as HTMLInputElement).checked,
    });
  } catch (error) {
    if (error instanceof Rejected) {
      if (error.status === 401 || error.status === 403) {
        saveOperation(undefined);
        stale = true;
        note(
          "This approval belongs to an expired or replaced sandbox. Start a new sandbox to continue.",
        );
        return "Rejected: " + error.message;
      }
      if (error.status >= 500) {
        current.state = "unknown";
        saveOperation(current);
        stale = true;
        render(snapshot);
        note(
          "Reservation service failed after the request was sent. Outcome unknown; check status or retry the same intent.",
        );
        return "Outcome unknown. Do not retry automatically.";
      }
      current.state = error.status === 429 ? "pending" : "rejected";
      saveOperation(current);
      stale = true;
      render(snapshot);
      note(
        error.status === 429
          ? error.message + " The same approved intent is available to retry."
          : "Reservation rejected: " + error.message,
      );
      return "Rejected: " + error.message;
    }
    current.state = "unknown";
    saveOperation(current);
    stale = true;
    render(snapshot);
    note("Reply interrupted. Check status or retry the same intent.");
    return "Outcome unknown. Do not retry automatically.";
  }
  current.state =
    result.outcome === "cancelled"
      ? "cancelled"
      : result.outcome === "created" || result.outcome === "replayed"
        ? "confirmed"
        : "rejected";
  current.receipt = result.receipt ?? current.receipt;
  saveOperation(current);
  const message =
    result.outcome === "replayed"
      ? "Same receipt returned. No additional usage."
      : result.outcome === "created"
        ? "Booking confirmed."
        : result.outcome === "cancelled"
          ? "This booking was cancelled."
          : "Reservation rejected: " + result.outcome + ".";
  try {
    await refresh();
    if (operation?.intent !== current.intent) {
      note(
        "Sandbox changed while the reservation was completing. Check the current sandbox status.",
      );
      return result.outcome;
    }
    if (current.receipt) el("hint").textContent = "Receipt: " + current.receipt;
    note(message);
  } catch {
    stale = true;
    render(snapshot);
    if (current.receipt)
      el("hint").textContent =
        "Receipt: " +
        current.receipt +
        ". Dashboard may be stale. Check status to refresh.";
    note(
      message +
        " Status refresh failed. Dashboard data may be stale; use Check status to refresh.",
    );
  }
  return result.outcome;
}
function wallet() {
  if (!client) {
    client = new AiConnect({ siteKey: snapshot.siteKey });
    client.subscribe((state) => {
      button("connect").textContent =
        state.status === "connected"
          ? "Disconnect " + state.providerName
          : "Connect AI Wallet";
      if (state.status === "noWallet")
        note("AI Wallet unavailable. Install it or use the scripted demo.");
    });
  }
  return client;
}
el("connect").onclick = () =>
  task(async () => {
    const w = wallet();
    if (w.state.status === "connected") await w.disconnect();
    else await w.connect();
    note(
      w.state.status === "connected"
        ? "Wallet connected."
        : "Wallet disconnected or unavailable.",
    );
  });
select("mode").onchange = () => {
  const live = select("mode").value === "live";
  el("wallet").hidden = !live;
  el("modeLabel").textContent = live ? "AI Wallet" : "Scripted";
  note(
    live
      ? "Connect your wallet. Only use fictional details."
      : "Scripted provider · real AI Connect tool loop.",
  );
};
el("book").onclick = () =>
  task(async () => {
    const details = { slot, guests: Number(select("guests").value) };
    const live = select("mode").value === "live";
    let session = scripted(details);
    if (live) {
      const state = wallet().state;
      if (state.status !== "connected") {
        note("Connect AI Wallet first.");
        return;
      }
      session = state.session;
    }
    let approved: Selection | undefined,
      decision = false,
      attempted = false;
    controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(90000),
    ]);
    signal.addEventListener(
      "abort",
      () => {
        if (controller?.signal === current && dialog.open)
          dialog.close("decline");
      },
      { once: true },
    );
    const current = controller.signal;
    el("stop").hidden = false;
    el("stream").textContent = "";
    note("Checking availability…");
    try {
      await run(
        session,
        live && prompt.value.trim()
          ? prompt.value.trim()
          : "Book " + details.guests + " guests at " + slot,
        {
          signal,
          text: (delta) => {
            if (live) el("stream").append(delta);
          },
          available: async () => {
            await refresh();
            return snapshot.available;
          },
          approve: async (value) => {
            decision = true;
            if (!snapshot.available.includes(value.slot)) {
              note("That seating is unavailable.");
              return false;
            }
            if (
              !(await confirmAction(
                "Reserve at " + value.slot + "?",
                value.guests +
                  (value.guests === 1 ? " guest" : " guests") +
                  " · Window table · 1 booking unit",
              ))
            ) {
              note("Declined. No booking request sent.");
              return false;
            }
            approved = value;
            return true;
          },
          reserve: async () => {
            if (!approved) throw Error("Approval missing");
            const answer = await post<{ intent: string }>("approve", approved);
            signal.throwIfAborted();
            saveOperation({
              intent: answer.intent,
              generation: snapshot.generation,
              state: "pending",
            });
            attempted = true;
            return commit();
          },
        },
      );
      if (!decision) note("No booking requested. See the server record.");
      else if (approved && !attempted)
        note("Could not register approval. No booking request sent.");
    } catch {
      note(
        attempted
          ? "Assistant stopped. Check the server record."
          : "Assistant stopped or unavailable. No booking submitted.",
      );
    } finally {
      controller = undefined;
      el("stop").hidden = true;
    }
  });
el("stop").onclick = () => controller?.abort();
el("retry").onclick = () =>
  task(async () => {
    if (operation) await commit(true);
  });
el("check").onclick = () =>
  task(async () => {
    try {
      await refresh();
      if (operation?.state === "unknown")
        note(
          "Status refreshed. This intent is not in the server record; retry the same intent to reconcile it safely.",
        );
      else note("Server record refreshed.");
    } catch (error) {
      stale = true;
      render(snapshot);
      note(
        error instanceof Rejected
          ? "Status refresh failed: " + error.message
          : "Status refresh failed. Dashboard data may be stale; try Check status again.",
      );
    }
  });
el("reset").onclick = () =>
  task(async () => {
    if (
      !(await confirmAction(
        "Start a new sandbox?",
        "This replaces the demo session in every tab of this browser.",
      ))
    )
      return;
    await post("session", { reset: true });
    saveOperation(undefined);
    location.reload();
  });
void task(async () => {
  const data = await post<Snapshot>("session");
  snapshot = data;
  const clearedOperation = data.sessionCreated === true && !!operation;
  if (clearedOperation) {
    saveOperation(undefined);
  } else if (
    operation &&
    operation.generation &&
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
  note(
    clearedOperation
      ? "Previous operation cleared because its session is no longer available."
      : "Scripted provider · real AI Connect tool loop.",
  );
});
