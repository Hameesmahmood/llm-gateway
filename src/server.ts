// The gateway's HTTP server: Node's own http module, no framework, so the overhead the gateway adds
// stays small and measurable.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type ApiKey, parseBearer } from "./auth.ts";
import type { RateLimiter } from "./ratelimit.ts";
import { MAX_BODY_BYTES, parseMessagesRequest } from "./request.ts";
import { newRequestId, type RouterDeps, route } from "./router.ts";

export interface Deps extends RouterDeps {
  /** Resolves if Redis answers; the readiness check depends on it. */
  pingRedis: () => Promise<void>;
  lookupKey: (raw: string) => Promise<ApiKey | null>;
  limiter: RateLimiter;
}

class HttpError extends Error {
  readonly status: number;
  readonly type: string;
  readonly headers: Record<string, string>;

  constructor(status: number, type: string, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.type = type;
    this.headers = headers;
  }
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function errorBody(type: string, message: string) {
  return { type: "error", error: { type, message } };
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "request_too_large", `the body is over ${MAX_BODY_BYTES} bytes`);
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_request_error", "the body isn't valid JSON");
  }
}

async function messages(deps: Deps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = parseBearer(req.headers.authorization);
  const key = raw ? await deps.lookupKey(raw) : null;
  if (!key) throw new HttpError(401, "authentication_error", "a valid API key is required (Authorization: Bearer ...)");

  const limit = await deps.limiter.take(key.id, key.rpm);
  if (!limit.allowed) {
    throw new HttpError(429, "rate_limited", `over ${key.rpm} requests a minute`, {
      "retry-after": String(Math.max(1, Math.ceil(limit.retryAfterMs / 1000))),
    });
  }

  const parsed = parseMessagesRequest(await readBody(req));
  if (!parsed.ok) throw new HttpError(400, "invalid_request_error", parsed.error);

  // A client that disconnects before its response is finished cancels the upstream attempt.
  const gone = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) gone.abort();
  });
  const requestId = String(req.headers["x-request-id"] ?? newRequestId());
  const scheduledAt = String(req.headers["x-scheduled-at"] ?? Date.now());
  const cacheHeader = req.headers["x-gateway-cache"] as string | undefined;
  await route(deps, key, parsed.request, { requestId, scheduledAt, clientGone: gone.signal, cacheHeader }, res);
}

export function createGateway(deps: Deps): Server {
  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const path = (req.url ?? "/").split("?")[0];
      if (req.method === "GET" && path === "/healthz") return json(res, 200, { status: "ok" });
      if (req.method === "GET" && path === "/readyz") {
        try {
          await deps.pingRedis();
          return json(res, 200, { status: "ready" });
        } catch {
          return json(res, 503, { status: "not ready", reason: "redis unreachable" });
        }
      }
      if (req.method === "POST" && path === "/v1/messages") return await messages(deps, req, res);
      if (deps.config.debug && req.method === "GET" && path === "/debug/breakers") {
        return json(res, 200, { transitions: deps.breakers.transitions });
      }
      if (deps.config.debug && req.method === "GET" && path === "/debug/attempts") {
        return json(res, 200, { attempts: deps.attempts ?? [] });
      }
      return json(res, 404, errorBody("not_found", `No route for ${req.method} ${path}`));
    } catch (error) {
      // Every failure ends the response: a thrown error must never leave a socket hanging.
      if (res.headersSent) {
        res.destroy();
      } else if (error instanceof HttpError) {
        json(res, error.status, errorBody(error.type, error.message), error.headers);
      } else {
        console.error("unexpected error:", error);
        json(res, 500, errorBody("api_error", "internal error"));
      }
    }
  });
}
