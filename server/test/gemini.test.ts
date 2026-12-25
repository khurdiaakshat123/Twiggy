import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetModelPreference, streamGemini } from "../src/agent/gemini.js";

/** Fake Gemini endpoint: `plan[model]` lists the HTTP statuses that model returns, in order. */
let plan: Record<string, { status: number; message?: string; retry?: string }[]>;
let calls: { model: string; body: any }[];

function ok(text: string): Response {
  const chunk = { candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 } };
  return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
}

beforeEach(() => {
  resetModelPreference();
  calls = [];
  vi.stubGlobal("fetch", async (url: string, init: any) => {
    const model = /models\/([^:]+):/.exec(String(url))![1];
    calls.push({ model, body: JSON.parse(init.body) });
    const next = plan[model]?.shift() ?? { status: 200 };
    if (next.status === 0) {
      // Accepts the request and never answers, like an overloaded streaming endpoint.
      return new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    }
    if (next.status === 200) return ok(`hi from ${model}`);
    const details = next.retry ? [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: next.retry }] : [];
    return new Response(JSON.stringify({ error: { code: next.status, message: next.message ?? "busy", details } }), { status: next.status });
  });
});
afterEach(() => vi.unstubAllGlobals());

const base = { apiKey: "k", system: "s", contents: [{ role: "user" as const, parts: [{ text: "hello" }] }] };

describe("Gemini model fallback", () => {
  it("moves to the next model when one is overloaded, and keeps using it", async () => {
    plan = { a: [{ status: 503 }, { status: 503 }] };
    const r = await streamGemini({ ...base, model: ["a", "b"] });
    expect(r.model).toBe("b");
    expect(r.text).toBe("hi from b");
    expect(calls.map((c) => c.model)).toEqual(["a", "a", "b"]); // one quick retry, then fallback

    calls = [];
    const r2 = await streamGemini({ ...base, model: ["a", "b"] });
    expect(r2.model).toBe("b");
    expect(calls.map((c) => c.model)).toEqual(["b"]); // no time wasted on the overloaded model
  });

  it("skips a model at once when its quota is used up or it is retired", async () => {
    plan = { a: [{ status: 429 }], b: [{ status: 404 }] };
    const r = await streamGemini({ ...base, model: ["a", "b", "c"] });
    expect(r.model).toBe("c");
    expect(calls.map((c) => c.model)).toEqual(["a", "b", "c"]);
  });

  it("gives up on a model that accepts the request but never answers", async () => {
    plan = { a: [{ status: 0 }] };
    const t0 = Date.now();
    const r = await streamGemini({ ...base, model: ["a", "b"] });
    expect(r.model).toBe("b");
    expect(Date.now() - t0).toBeLessThan(3000); // timeout is 400 ms in tests
  });

  it("skips a model whose daily quota is used up until it resets", async () => {
    plan = { a: [{ status: 429, retry: "11040s" }] }; // hours away: the daily limit
    await streamGemini({ ...base, model: ["a", "b"] });
    calls = [];
    plan = { a: [{ status: 200 }] };
    const r = await streamGemini({ ...base, model: ["a", "c"] }); // different list: no preference, a is skipped
    expect(r.model).toBe("c");
    expect(calls.map((c) => c.model)).toEqual(["c"]);
  });

  it("still tries a model after a per-minute limit", async () => {
    plan = { a: [{ status: 429, retry: "20s" }] };
    await streamGemini({ ...base, model: ["a", "b"] });
    calls = [];
    const r = await streamGemini({ ...base, model: ["a", "c"] });
    expect(r.model).toBe("a");
  });

  it("does not fall back on a request error", async () => {
    plan = { a: [{ status: 400, message: "Invalid JSON payload" }] };
    await expect(streamGemini({ ...base, model: ["a", "b"] })).rejects.toThrow(/400 \(a\)/);
    expect(calls).toHaveLength(1);
  });

  it("replays with placeholder thought signatures after a signature error", async () => {
    plan = { a: [{ status: 400, message: "Function call is missing a thought_signature" }] };
    const contents = [
      { role: "user" as const, parts: [{ text: "dosa" }] },
      { role: "model" as const, parts: [{ functionCall: { name: "search_restaurants", args: {} }, thoughtSignature: "from-another-model" }] },
      { role: "user" as const, parts: [{ functionResponse: { name: "search_restaurants", response: {} } }] },
    ];
    const r = await streamGemini({ ...base, contents, model: ["a"] });
    expect(r.model).toBe("a");
    expect(calls).toHaveLength(2);
    expect(calls[1].body.contents[1].parts[0].thoughtSignature).toBe("skip_thought_signature_validator");
  });

  it("works with a single model string", async () => {
    plan = {};
    const r = await streamGemini({ ...base, model: "solo" });
    expect(r.model).toBe("solo");
  });
});
