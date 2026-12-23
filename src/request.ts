import type { IncomingMessage } from "node:http";

export class RequestProblem extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function readJsonBody(
  request: IncomingMessage,
  maxBytes = 2048,
): Promise<unknown> {
  const contentType = request.headers["content-type"]?.split(";", 1)[0].trim();
  if (contentType?.toLowerCase() !== "application/json")
    throw new RequestProblem(400, "Expected a JSON request");
  const declared = request.headers["content-length"];
  if (declared !== undefined && Number(declared) > maxBytes) {
    request.resume();
    throw new RequestProblem(413, "Request too large");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) throw new RequestProblem(413, "Request too large");
    chunks.push(bytes);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestProblem(400, "Invalid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new RequestProblem(400, "Invalid body");
  return value;
}
