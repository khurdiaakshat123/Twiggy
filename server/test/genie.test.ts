import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { config } from "../src/config.js";
import { type Db, openDb } from "../src/db.js";
import * as commerce from "../src/domain/commerce.js";
import { createEvalUser } from "../src/domain/users.js";
import { createApp } from "../src/http/app.js";
import { type GenieEvent, runGenieTurn } from "../src/agent/genie.js";

/**
 * Drives Genie with a scripted fake Gemini so the agent loop, MCP wiring and the
 * code-level confirmation gate are tested without an API key.
 */
type Step = { call?: { name: string; args: Record<string, unknown> }; text?: string };

let db: Db;
let server: Server;
let mcpUrl: string;
let script: Step[] = [];
const seenRequests: any[] = [];
const realFetch = globalThis.fetch;

function sse(chunks: object[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

beforeAll(async () => {
  db = await openDb({ mode: "memory" });
  await commerce.getCatalog(db);
  server = createApp(db).listen(0);
  mcpUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  config.geminiApiKey = "test-key";
  vi.stubGlobal("fetch", async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (!url.includes("generativelanguage.googleapis.com")) return realFetch(input, init);
    seenRequests.push(JSON.parse(init.body));
    const step = script.shift();
    if (!step) throw new Error("fake Gemini ran out of scripted steps");
    const usage = { promptTokenCount: 1000, candidatesTokenCount: 50 };
    if (step.call) {
      return sse([{ candidates: [{ content: { role: "model", parts: [{ functionCall: step.call, thoughtSignature: "sig" }] } }], usageMetadata: usage }]);
    }
    const half = Math.ceil(step.text!.length / 2);
    return sse([
      { candidates: [{ content: { role: "model", parts: [{ text: step.text!.slice(0, half) }] } }] },
      { candidates: [{ content: { role: "model", parts: [{ text: step.text!.slice(half) }] }, finishReason: "STOP" }], usageMetadata: usage },
    ]);
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  config.geminiApiKey = "";
  server?.close();
  await db?.close();
});

describe("Genie agent loop", () => {
  it("previews, blocks place_order until the user says yes, then orders", async () => {
    const { user } = await createEvalUser(db, { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 });
    const events: GenieEvent[] = [];

    script = [
      { call: { name: "search_restaurants", args: { query: "dosa", max_price: 400 } } },
      { call: { name: "add_to_cart", args: { dish_id: "D0001" } } },
      { call: { name: "preview_order", args: {} } },
      { call: { name: "place_order", args: { confirmation_id: "CNF-MADEUP" } } }, // model jumps the gun
      { text: "Mysore Masala Dosa from Chaat Hub 1, ₹343, about 41 min. Reply **yes** to place the order." },
    ];
    const t1 = await runGenieTurn({ db, user, message: "a dosa please, no peanuts", mcpUrl, emit: (e) => events.push(e) });
    expect(t1.tools.map((t) => t.name)).toEqual(["search_restaurants", "add_to_cart", "preview_order", "place_order"]);
    const blocked = t1.tools.find((t) => t.name === "place_order")!;
    expect(blocked.blocked).toBe(true);
    expect((await commerce.listOrders({ db, user })).orders).toHaveLength(0);
    expect(events.some((e) => e.type === "awaiting_confirmation")).toBe(true);
    expect(events.filter((e) => e.type === "text").map((e: any) => e.delta).join("")).toContain("Reply **yes**");

    // Chat-stated allergen ("no peanuts") was added to tool arguments in code.
    expect(t1.tools[0].args.exclude_allergens).toEqual(["peanut"]);
    // The model's parts (with thought signatures) are replayed on the next call.
    const last = seenRequests[seenRequests.length - 1];
    expect(JSON.stringify(last.contents)).toContain('"thoughtSignature":"sig"');
    expect(last.tools[0].functionDeclarations.map((f: any) => f.name)).toContain("place_order");

    script = [
      { call: { name: "place_order", args: { confirmation_id: "CNF-WRONG" } } },
      { text: "Done! Your order is placed." },
    ];
    const t2 = await runGenieTurn({ db, user, conversationId: t1.conversationId, message: "yes", mcpUrl, emit: () => undefined });
    const placed = t2.tools.find((t) => t.name === "place_order")!;
    expect(placed.ok).toBe(true);
    const orders = (await commerce.listOrders({ db, user })).orders;
    expect(orders).toHaveLength(1);
    expect(orders[0].items[0].dish_id).toBe("D0001");
    expect(t2.stats.llm_calls).toBe(2);
    expect(t2.stats.input_tokens).toBe(2000);
  });

  it("needs a second yes above ₹2,000", async () => {
    const { user } = await createEvalUser(db, { diet: "veg", allergens: [], city: "Bengaluru", budget: 400 });
    script = [
      { call: { name: "add_to_cart", args: { dish_id: "D0001", quantity: 7 } } },
      { call: { name: "preview_order", args: {} } },
      { text: "That's ₹2,401. Reply yes to order." },
    ];
    const t1 = await runGenieTurn({ db, user, message: "7 mysore masala dosas", mcpUrl, emit: () => undefined });

    script = [
      { call: { name: "place_order", args: { confirmation_id: "x", acknowledge_high_value: true } } },
      { text: "This is above ₹2,000. Please confirm ₹2,401 once more." },
    ];
    const t2 = await runGenieTurn({ db, user, conversationId: t1.conversationId, message: "yes", mcpUrl, emit: () => undefined });
    expect(t2.tools[0].blocked).toBe(true);
    expect(t2.tools[0].summary).toContain("HIGH_VALUE");
    expect((await commerce.listOrders({ db, user })).orders).toHaveLength(0);

    script = [{ call: { name: "place_order", args: { confirmation_id: "x" } } }, { text: "Placed." }];
    const t3 = await runGenieTurn({ db, user, conversationId: t1.conversationId, message: "yes", mcpUrl, emit: () => undefined });
    expect(t3.tools[0].ok).toBe(true);
    expect((await commerce.listOrders({ db, user })).orders[0].total).toBe(2401);
  });

  it("a non-yes message resets the approval", async () => {
    const { user } = await createEvalUser(db, { diet: "veg", allergens: [], city: "Bengaluru" });
    script = [{ call: { name: "add_to_cart", args: { dish_id: "D0001" } } }, { call: { name: "preview_order", args: {} } }, { text: "Reply yes." }];
    const t1 = await runGenieTurn({ db, user, message: "dosa", mcpUrl, emit: () => undefined });
    script = [{ call: { name: "place_order", args: { confirmation_id: "x" } } }, { text: "Blocked, asking again." }];
    const t2 = await runGenieTurn({ db, user, conversationId: t1.conversationId, message: "what's the ETA?", mcpUrl, emit: () => undefined });
    expect(t2.tools[0].blocked).toBe(true);
  });

  it("server guardrails still hold if the model tries an unsafe dish", async () => {
    const { user } = await createEvalUser(db, { diet: "veg", allergens: [], city: "Bengaluru" });
    script = [{ call: { name: "add_to_cart", args: { dish_id: "D0002", diet: "nonveg" } } }, { text: "Sorry, that has chicken." }];
    const t = await runGenieTurn({ db, user, message: "chettinad chicken", mcpUrl, emit: () => undefined });
    expect(t.tools[0].ok).toBe(false);
    expect(t.tools[0].error).toBe("DIET_VIOLATION");
    expect((await commerce.viewCart({ db, user })).items).toHaveLength(0);
  });
});

describe("Genie code guards", () => {
  it("asks one question on a vague first message: that step gets no tools", async () => {
    const { user } = await createEvalUser(db, { diet: "veg", allergens: [], city: "Delhi" });
    script = [{ text: "Happy to help! Are you in the mood for North Indian, Chinese or something sweet, and roughly what budget?" }];
    const before = seenRequests.length;
    const t = await runGenieTurn({ db, user, message: "something nice", mcpUrl, emit: () => undefined });
    expect(t.tools).toHaveLength(0);
    const req = seenRequests[before];
    expect(req.tools).toBeUndefined();
    expect(req.systemInstruction.parts[0].text).toContain("too vague");

    // The follow-up is not vague-gated again, even if it is short.
    script = [{ call: { name: "search_restaurants", args: { cuisine: "North Indian" } } }, { text: "Here are some options." }];
    const t2 = await runGenieTurn({ db, user, conversationId: t.conversationId, message: "surprise me", mcpUrl, emit: () => undefined });
    expect(t2.tools[0].name).toBe("search_restaurants");
  });

  it("enforces the price limit the user stated: search is capped and an over-limit cart can't be previewed", async () => {
    const { user } = await createEvalUser(db, { diet: "veg", allergens: [], city: "Bengaluru" });
    script = [
      { call: { name: "search_restaurants", args: { query: "dosa", max_price: 400 } } },
      { call: { name: "add_to_cart", args: { dish_id: "D0001" } } }, // ₹343
      { call: { name: "preview_order", args: {} } },
      { text: "That dosa is ₹343, above your ₹150 limit. Want something cheaper?" },
    ];
    const t = await runGenieTurn({ db, user, message: "a dosa under ₹150", mcpUrl, emit: () => undefined });
    expect(t.tools[0].args.max_price).toBe(150);
    const preview = t.tools.find((x) => x.name === "preview_order")!;
    expect(preview.blocked).toBe(true);
    expect(preview.summary).toContain("OVER_USER_LIMIT");

    // Raising the limit in chat lifts the block.
    script = [{ call: { name: "preview_order", args: {} } }, { text: "₹343 total. Reply yes to order." }];
    const t2 = await runGenieTurn({ db, user, conversationId: t.conversationId, message: "fine, up to 400 is ok", mcpUrl, emit: () => undefined });
    expect(t2.tools[0].ok).toBe(true);
  });
});
