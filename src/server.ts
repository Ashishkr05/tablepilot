import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { ledger, Problem } from "./ledger.ts";

const store = ledger(process.env.DB_PATH ?? "tablepilot.sqlite");
const port = Number(process.env.PORT ?? 4607);
const faults = process.env.FAULTS === "1";
const limit = Number(process.env.RATE_LIMIT ?? 30);
const buckets = new Map<string, { until: number; used: number }>();
const assets = new Map([
  ["/", ["text/html", "index.html"]],
  ["/app.js", ["text/javascript", "app.js"]],
  ["/style.css", ["text/css", "style.css"]],
]);
function consume(key: string) {
  const now = Date.now();
  for (const [id, b] of buckets) if (b.until <= now) buckets.delete(id);
  const bucket = buckets.get(key) ?? { until: now + 60000, used: 0 };
  buckets.set(key, bucket);
  return ++bucket.used > limit ? Math.ceil((bucket.until - now) / 1000) : 0;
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
    const url = req.url ?? "";
    const asset = assets.get(url);
    if (asset && req.method === "GET") {
      const bytes = readFileSync("public/" + asset[1]);
      res.writeHead(200, { "Content-Type": asset[0] + "; charset=utf-8" });
      return res.end(bytes);
    }
    if (
      req.method !== "POST" ||
      req.headers["content-type"] !== "application/json" ||
      req.headers["x-tablepilot"] !== "1"
    )
      return send(400, { error: "Expected a JSON request" });
    if (
      req.headers.origin &&
      req.headers.origin !== "http://" + req.headers.host
    )
      return send(403, { error: "Origin rejected" });
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 2048) return send(413, { error: "Request too large" });
    }
    const data = JSON.parse(body);
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new Problem(400, "Invalid body");
    let id =
      req.headers.cookie?.match(/(?:^|; *)tp=([a-f0-9-]{36})(?:;|$)/)?.[1] ??
      "";
    const start =
      url === "/session" && (!store.alive(id) || data.reset === true);
    if (!start && !store.alive(id))
      throw new Problem(401, "Session expired. Reload to begin again.");
    const wait = consume(start ? "new:" + req.socket.remoteAddress : id);
    if (wait) {
      res.setHeader("Retry-After", wait);
      return send(429, {
        error: "Rate limit reached. Retry in " + wait + "s.",
      });
    }
    if (start) {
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
          faults,
          siteKey: process.env.PUBLIC_SITE_KEY,
        });
      case "/approve":
        return send(201, store.approve(id, data));
      case "/cancel":
        if (typeof data.receipt !== "string")
          throw new Problem(400, "Missing receipt");
        return send(200, store.cancel(id, data.receipt));
      case "/reserve": {
        if (
          typeof data.intent !== "string" ||
          Object.keys(data).some((k) => !["intent", "drop"].includes(k))
        )
          throw new Problem(400, "Pass the approved intent only");
        const result = store.reserve(id, data.intent);
        if (faults && data.drop === true && result.status === 201) {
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
    if (error instanceof SyntaxError)
      return send(400, { error: "Invalid JSON" });
    send(500, { error: "Unable to complete request" });
  }
});
server.listen(port, process.env.BIND ?? "127.0.0.1", () => {
  const addr = server.address();
  if (addr && typeof addr !== "string")
    console.log("http://127.0.0.1:" + addr.port);
});
