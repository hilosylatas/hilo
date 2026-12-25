import { z } from "zod";
import { isHostname } from "./client-hello.ts";

const schema = z.object({
  HILO_ROUTES: z.string().min(1),
  HILO_PUBLIC_PORT: z.coerce.number().int().default(8443),
  HILO_MAC_PORT: z.coerce.number().int().default(8080),
  HILO_PROXY_HEADER: z.enum(["true", "false"]).default("false"),
});

/** Parses `host=sha256hex,host=sha256hex`. */
export function parseRoutes(value: string): Map<string, Buffer> {
  const routes = new Map<string, Buffer>();
  for (const entry of value.split(",")) {
    const [host = "", hash = "", extra] = entry.trim().toLowerCase().split("=");
    const valid = isHostname(host) && /^[0-9a-f]{64}$/.test(hash);
    if (!valid || extra !== undefined || routes.has(host)) {
      throw new Error("HILO_ROUTES must be host=sha256hex, comma-separated.");
    }
    routes.set(host, Buffer.from(hash, "hex"));
  }
  return routes;
}

export function loadConfig(env = process.env) {
  const parsed = schema.parse(env);
  return {
    routes: parseRoutes(parsed.HILO_ROUTES),
    publicPort: parsed.HILO_PUBLIC_PORT,
    macPort: parsed.HILO_MAC_PORT,
    proxyHeader: parsed.HILO_PROXY_HEADER === "true",
  };
}
