import { corsHeaders } from "./cors.ts";

export const MAX_QUERY_CHARS = 4_000;
export const PUBLIC_LIMITS = {
  "rag-chat": { client: 30, global: 300 },
  "search-knowledge": { client: 60, global: 600 },
  "list-documents": { client: 120, global: 1200 },
} as const;

export class RequestError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export function publicJson(body: unknown, status: number, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// Check actual bytes, including chunked requests and dishonest Content-Length values.
export async function readBoundedJson(req: Request, maxBytes = 16_384): Promise<Record<string, unknown>> {
  const length = req.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes)) {
    throw new RequestError("Request body too large or invalid Content-Length", 413);
  }
  if (!req.body) return {};
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new RequestError("Request body too large", 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (!size) return {};
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new RequestError("Invalid JSON body", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new RequestError("JSON body must be an object", 400);
  }
  return body as Record<string, unknown>;
}

export async function enforcePublicRateLimit(
  req: Request,
  endpoint: keyof typeof PUBLIC_LIMITS,
  config: { supabaseUrl: string; serviceRoleKey: string; fetchImpl?: typeof fetch },
): Promise<Response | null> {
  const unavailable = () => publicJson({ error: "Rate limiting temporarily unavailable" }, 503, { "Retry-After": "5" });
  if (!config.supabaseUrl || !config.serviceRoleKey) return unavailable();
  try {
    // Forwarded addresses are hints unless the ingress overwrites them. A separate,
    // shared endpoint budget cannot be bypassed by rotating any request header.
    const address = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown-ip";
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(config.serviceRoleKey),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(address));
    const clientKey = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const limits = PUBLIC_LIMITS[endpoint];
    const response = await (config.fetchImpl ?? fetch)(
      `${config.supabaseUrl.replace(/\/$/, "")}/rest/v1/rpc/consume_public_request_limit`,
      {
        method: "POST",
        headers: {
          apikey: config.serviceRoleKey,
          Authorization: `Bearer ${config.serviceRoleKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          p_endpoint: endpoint,
          p_client_key: clientKey,
          p_client_limit: limits.client,
          p_global_limit: limits.global,
        }),
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (!response.ok) return unavailable();
    const payload = await response.json();
    const row = Array.isArray(payload) ? payload[0] : payload;
    if (
      typeof row?.allowed !== "boolean" || !Number.isFinite(row.retry_after_seconds) ||
      row.retry_after_seconds < 0 || row.retry_after_seconds > 60
    ) return unavailable();
    if (row.allowed) return null;
    const retryAfter = Math.max(1, Math.ceil(row.retry_after_seconds));
    return publicJson({ error: "Rate limit exceeded", retry_after_seconds: retryAfter }, 429, {
      "Retry-After": String(retryAfter),
    });
  } catch {
    return unavailable();
  }
}

export function runtimeRateLimit(req: Request, endpoint: keyof typeof PUBLIC_LIMITS) {
  return enforcePublicRateLimit(req, endpoint, {
    supabaseUrl: Deno.env.get("SUPABASE_URL") ?? "",
    serviceRoleKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  });
}
