import { AiConnect } from "@tensorpass/aiconnect";
import { run, scripted } from "./assistant.ts";
import { slots, quota, type Snapshot, type Selection } from "./domain.ts";
const el = (id: string) => document.getElementById(id)!;
const button = (id: string) => el(id) as HTMLButtonElement;
const select = (id: string) => el(id) as HTMLSelectElement;
const dialog = document.querySelector("dialog")!;
const prompt = el("prompt") as HTMLTextAreaElement;
const note = (message: string) => (el("note").textContent = message);
let slot = "19:00",
  snapshot: Snapshot,
  busy = false;
let client: AiConnect | undefined, controller: AbortController | undefined;
const key = "tp-intent-v2";
let intent = sessionStorage.getItem(key);
class Rejected extends Error {}
async function post<T>(path: string, data: object = {}): Promise<T> {
  const response = await fetch("/" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-TablePilot": "1" },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(8000),
  });
  const result = await response.json();
  if (!response.ok) throw new Rejected(result.error ?? result.outcome);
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
  button("retry").disabled = busy || !intent;
  button("book").disabled =
    busy || !snapshot?.available.includes(slot) || snapshot.units >= quota;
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
  el("state").textContent = active
    ? "Booking confirmed"
    : data.attempts
      ? "No active bookings"
      : "Ready for service";
  el("hint").textContent =
    "Open slots · " + data.available.length + " of " + slots.length;
  el("quota").textContent = quota - data.units + " of " + quota + " units left";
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
            await refresh();
            note("Cancelled. Table released.");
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
  render(await post<Snapshot>("status"));
}
async function commit(retry = false) {
  try {
    const result = await post<{ outcome: string }>("reserve", {
      intent,
      drop: !retry && (el("drop") as HTMLInputElement).checked,
    });
    note(
      result.outcome === "replayed"
        ? "Same receipt returned. No additional usage."
        : result.outcome === "created"
          ? "Booking confirmed."
          : "This booking was cancelled.",
    );
    await refresh();
    return result.outcome;
  } catch (e) {
    if (e instanceof Rejected) {
      note(e.message);
      await refresh();
      return "Rejected: " + e.message;
    }
    el("state").textContent = "Outcome unknown";
    el("hint").textContent = "Last known data may be stale.";
    for (const id of ["attempts", "units", "active", "replays"])
      el(id).textContent = "—";
    note("Reply interrupted. Check status or retry the same intent.");
    return "Outcome unknown. Do not retry automatically.";
  }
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
            intent = answer.intent;
            sessionStorage.setItem(key, intent);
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
    if (intent) await commit(true);
  });
el("check").onclick = () =>
  task(async () => {
    await refresh();
    note("Server record refreshed.");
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
    sessionStorage.removeItem(key);
    location.reload();
  });
void task(async () => {
  render(await post<Snapshot>("session"));
  note("Scripted provider · real AI Connect tool loop.");
});
