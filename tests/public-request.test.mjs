import test from "node:test";
import assert from "node:assert/strict";
import {
  enforcePublicRateLimit,
  readBoundedJson,
} from "../supabase/functions/_shared/public-request.ts";

function bodyRequest(text, headers = {}) {
  return new Request("https://example.test", { method: "POST", body: text, headers });
}

test("body bounds count actual UTF-8 bytes despite a false Content-Length", async () => {
  await assert.rejects(readBoundedJson(bodyRequest('"ééé"', { "content-length": "1" }), 6), { status: 413 });
  assert.deepEqual(await readBoundedJson(bodyRequest('{"query":"ok"}')), { query: "ok" });
});

test("chunked bodies are cancelled once the byte limit is crossed", async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(5));
      controller.enqueue(new Uint8Array(5));
    },
    cancel() { cancelled = true; },
  });
  const req = new Request("https://example.test", { method: "POST", body: stream, duplex: "half" });
  await assert.rejects(readBoundedJson(req, 8), { status: 413 });
  assert.equal(cancelled, true);
});

test("malformed JSON and non-object bodies produce client errors", async () => {
  for (const body of ["{broken", "null", "[]", '"text"']) {
    await assert.rejects(readBoundedJson(bodyRequest(body)), { status: 400 });
  }
});

test("Origin rotation does not change quota identity and raw IPs are not stored", async () => {
  const calls = [];
  const config = {
    supabaseUrl: "https://backend.test",
    serviceRoleKey: "test-only-service-key",
    fetchImpl: async (_url, init) => {
      calls.push(JSON.parse(init.body));
      return Response.json([{ allowed: true, retry_after_seconds: 0 }]);
    },
  };
  for (const origin of ["https://one.test", "https://two.test"]) {
    const req = new Request("https://example.test", { headers: { origin, "x-forwarded-for": "192.0.2.1" } });
    assert.equal(await enforcePublicRateLimit(req, "rag-chat", config), null);
  }
  assert.deepEqual(calls[0], calls[1]);
  assert.match(calls[0].p_client_key, /^[0-9a-f]{64}$/);
  assert.equal(calls[0].p_global_limit, 300);
  assert.equal(JSON.stringify(calls).includes("192.0.2.1"), false);
});

test("shared storage exhaustion returns 429 and a usable Retry-After", async () => {
  const result = await enforcePublicRateLimit(new Request("https://example.test"), "search-knowledge", {
    supabaseUrl: "https://backend.test",
    serviceRoleKey: "test-only-service-key",
    fetchImpl: async () => Response.json([{ allowed: false, retry_after_seconds: 12 }]),
  });
  assert.equal(result.status, 429);
  assert.equal(result.headers.get("Retry-After"), "12");
});

test("unavailable, malformed, and failed quota storage fails closed", async () => {
  for (const fetchImpl of [
    async () => new Response("unavailable", { status: 503 }),
    async () => Response.json([{ allowed: "yes" }]),
    async () => { throw new Error("network unavailable"); },
  ]) {
    const response = await enforcePublicRateLimit(new Request("https://example.test"), "list-documents", {
      supabaseUrl: "https://backend.test", serviceRoleKey: "test-only-service-key", fetchImpl,
    });
    assert.equal(response.status, 503);
  }
});
