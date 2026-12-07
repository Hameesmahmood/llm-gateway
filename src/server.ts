// The gateway's HTTP server: Node's own http module, no framework, so the overhead the gateway adds
// stays small and measurable.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface Deps {
  /** Resolves if Redis answers; the readiness check depends on it. */
  pingRedis: () => Promise<void>;
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

export function createGateway(deps: Deps): Server {
  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && path === "/healthz") {
      return json(res, 200, { status: "ok" });
    }
    if (req.method === "GET" && path === "/readyz") {
      try {
        await deps.pingRedis();
        return json(res, 200, { status: "ready" });
      } catch {
        return json(res, 503, { status: "not ready", reason: "redis unreachable" });
      }
    }
    if (path === "/v1/messages") {
      // Lands on Tuesday and Wednesday: auth, limits, budgets, routing, streaming.
      return json(res, 501, { type: "error", error: { type: "not_implemented", message: "/v1/messages isn't built yet" } });
    }
    return json(res, 404, { type: "error", error: { type: "not_found", message: `No route for ${req.method} ${path}` } });
  });
}
