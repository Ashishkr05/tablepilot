import { isIP } from "node:net";

export interface Config {
  port: number;
  bind: string;
  databasePath: string;
  rateLimit: number;
  faults: boolean;
  publicSiteKey?: string;
}

function integer(
  name: string,
  value: string | undefined,
  fallback: number,
  minimum = 1,
) {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value))
    throw new Error(`${name} must be an integer of at least ${minimum}`);
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < minimum)
    throw new Error(`${name} must be an integer of at least ${minimum}`);
  return result;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = integer("PORT", env.PORT, 4607, 0);
  if (port > 65535)
    throw new Error(
      "PORT must be between 0 and 65535; 0 selects an ephemeral port",
    );
  const bind = env.BIND === undefined ? "127.0.0.1" : env.BIND.trim();
  if (!bind.trim()) throw new Error("BIND must not be empty");
  if (
    isIP(bind) === 0 &&
    !/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(bind)
  )
    throw new Error("BIND must be an IP address or hostname");
  const databasePath = env.DB_PATH ?? "tablepilot.sqlite";
  if (!databasePath.trim()) throw new Error("DB_PATH must not be empty");
  const rateLimit = integer("RATE_LIMIT", env.RATE_LIMIT, 30);
  if (env.FAULTS !== undefined && env.FAULTS !== "0" && env.FAULTS !== "1")
    throw new Error("FAULTS must be 0 or 1");
  const requestedFaults = env.FAULTS === "1";
  const loopback = ["127.0.0.1", "::1", "localhost"].includes(bind);
  const isolatedDemo = env.LOCAL_DEMO_CONTAINER === "1" && bind === "0.0.0.0";
  if (requestedFaults && !loopback && !isolatedDemo)
    throw new Error(
      "FAULTS=1 requires a loopback bind or the isolated local demo container configuration",
    );
  if (
    env.LOCAL_DEMO_CONTAINER !== undefined &&
    env.LOCAL_DEMO_CONTAINER !== "0" &&
    env.LOCAL_DEMO_CONTAINER !== "1"
  )
    throw new Error("LOCAL_DEMO_CONTAINER must be 0 or 1");
  const publicSiteKey = env.PUBLIC_SITE_KEY?.trim() || undefined;
  if (publicSiteKey && publicSiteKey.length > 512)
    throw new Error("PUBLIC_SITE_KEY is too long");
  return {
    port,
    bind,
    databasePath,
    rateLimit,
    faults: requestedFaults,
    publicSiteKey,
  };
}
