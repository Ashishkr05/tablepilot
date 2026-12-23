import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { ledger, Problem } from "./ledger.ts";
import { loadConfig } from "./config.ts";
import { readJsonBody, RequestProblem } from "./request.ts";

const config = loadConfig();
const store = ledger(config.databasePath);
const buckets = new Map<string, { until: number; used: number }>();
const assets = new Map([
  ["/", ["text/html", "index.html"]],
  ["/app.js", ["text/javascript", "app.js"]],
  ["/callback.js", ["text/javascript", "callback.js"]],
  ["/signin-callback.html", ["text/html", "signin-callback.html"]],
  ["/style.css", ["text/css", "style.css"]],
]);
function consume(key: string) {
  const now = Date.now();
  for (const [id, b] of buckets) if (b.until <= now) buckets.delete(id);
  const bucket = buckets.get(key) ?? { until: now + 60000, used: 0 };
  buckets.set(key, bucket);
  return ++bucket.used > config.rateLimit
    ? Math.ceil((bucket.until - now) / 1000)
    : 0;
}
const server = createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  const send = (status: number, data: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  };
  try {
    const url = new URL(req.url ?? "/", "http://localhost").pathname;
    const asset = assets.get(url);
    if (asset && req.method === "GET") {
      const bytes = readFileSync("public/" + asset[1]);
      res.writeHead(200, { "Content-Type": asset[0] + "; charset=utf-8" });
      return res.end(bytes);
    }
    if (req.method !== "POST" || req.headers["x-tablepilot"] !== "1")
      return send(400, { error: "Expected a JSON request" });
    if (
      req.headers.origin &&
      req.headers.origin !== "http://" + req.headers.host
    )
      return send(403, { error: "Origin rejected" });
    const data = (await readJsonBody(req)) as Record<string, unknown>;
    if (
      url === "/session" &&
      (Object.keys(data).some(
        (key) => !["reset", "expectedGeneration"].includes(key),
      ) ||
        (data.reset !== undefined && typeof data.reset !== "boolean") ||
        (data.expectedGeneration !== undefined &&
          typeof data.expectedGeneration !== "string") ||
        (data.reset === true && typeof data.expectedGeneration !== "string") ||
        (data.reset !== true && data.expectedGeneration !== undefined))
    )
      throw new Problem(400, "Invalid session request");
    let id =
      req.headers.cookie?.match(/(?:^|; *)tp=([a-f0-9-]{36})(?:;|$)/)?.[1] ??
      "";
    const reset = url === "/session" && data.reset === true;
    const start = url === "/session" && !reset && !store.alive(id);
    if (!reset && !start && !store.alive(id))
      throw new Problem(401, "Session expired. Reload to begin again.");
    const wait = consume(
      start || reset ? "new:" + req.socket.remoteAddress : id,
    );
    if (wait) {
      res.setHeader("Retry-After", wait);
      return send(429, {
        error: "Rate limit reached. Retry in " + wait + "s.",
      });
    }
    if (reset) {
      id = store.reset(id, data.expectedGeneration as string);
      res.setHeader(
        "Set-Cookie",
        "tp=" + id + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600",
      );
    } else if (start) {
      id = store.open();
      res.setHeader(
        "Set-Cookie",
        "tp=" + id + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600",
      );
    }
    switch (url) {
      case "/session":
      case "/status":
        return send(200, {
          ...store.snapshot(id),
          faults: config.faults,
          sessionCreated: url === "/session" ? start || reset : undefined,
          siteKey: config.publicSiteKey,
        });
      case "/approve":
        if (
          Object.keys(data).some(
            (key) =>
              !["slot", "guests", "expectedGeneration"].includes(key),
          ) ||
          typeof data.slot !== "string" ||
          typeof data.guests !== "number" ||
          typeof data.expectedGeneration !== "string"
        )
          throw new Problem(400, "Invalid seating or party size");
        return send(
          201,
          store.approve(
            id,
            { slot: data.slot, guests: data.guests },
            data.expectedGeneration,
          ),
        );
      case "/cancel":
        if (
          Object.keys(data).some(
            (key) => !["receipt", "expectedGeneration"].includes(key),
          ) ||
          typeof data.receipt !== "string" ||
          typeof data.expectedGeneration !== "string"
        )
          throw new Problem(400, "Missing receipt");
        return send(
          200,
          store.cancel(id, data.receipt, data.expectedGeneration),
        );
      case "/reserve": {
        if (
          typeof data.intent !== "string" ||
          (data.drop !== undefined && typeof data.drop !== "boolean") ||
          typeof data.expectedGeneration !== "string" ||
          Object.keys(data).some(
            (key) =>
              !["intent", "drop", "expectedGeneration"].includes(key),
          )
        )
          throw new Problem(400, "Pass the approved intent only");
        const result = store.reserve(
          id,
          data.intent,
          data.expectedGeneration,
        );
        if (config.faults && data.drop === true && result.status === 201) {
          // Partial response prevents a transparent browser retry on a reused connection.
          res.writeHead(201, {
            "Content-Type": "application/json",
            "Content-Length": 100,
          });
          res.write("{", () => res.destroy());
          return;
        }
        return send(result.status, result);
      }
      default:
        throw new Problem(404, "Unknown route");
    }
  } catch (error) {
    if (error instanceof Problem)
      return send(error.status, { error: error.message });
    if (error instanceof RequestProblem)
      return send(error.status, { error: error.message });
    send(500, { error: "Unable to complete request" });
  }
});
server.once("error", (error: NodeJS.ErrnoException) => {
  store.close();
  if (error.code === "EADDRINUSE")
    console.error(
      `Port ${config.port} is already in use. Set PORT to a free port (for example, 4608) and run npm run lab again.`,
    );
  else
    console.error(
      `TablePilot could not listen on ${config.bind}:${config.port}${error.code ? ` (${error.code})` : ""}.`,
    );
  process.exitCode = 1;
});
server.listen(config.port, config.bind, () => {
  const addr = server.address();
  if (addr && typeof addr !== "string")
    console.log("http://127.0.0.1:" + addr.port);
});
let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  server.close(() => store.close());
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
