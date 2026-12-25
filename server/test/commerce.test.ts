import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import * as commerce from "../src/domain/commerce.js";
import { CommerceError, type User } from "../src/domain/rules.js";
import { createEvalUser } from "../src/domain/users.js";
import { createApp } from "../src/http/app.js";

let db: Db;
let server: Server;
let base: string;

beforeAll(async () => {
  db = await openDb({ mode: "memory" });
  await commerce.getCatalog(db);
  server = createApp(db).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server?.close();
  await db?.close();
});

async function newUser(profile: Record<string, unknown>): Promise<{ user: User; token: string; ctx: commerce.Ctx }> {
  const { user, token } = await createEvalUser(db, profile);
  return { user, token, ctx: { db, user } };
}

async function expectCode(p: Promise<unknown>, code: string) {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(CommerceError);
    expect((e as CommerceError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}, but the call succeeded`);
}

describe("catalogue", () => {
  it("seeds the dataset with ids unchanged", async () => {
    const [{ n }] = await db.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM dishes");
    expect(n).toBe(3000);
    const cat = await commerce.getCatalog(db);
    expect(cat.restaurants.size).toBe(120);
    expect(cat.dishes.get("D0001")?.restaurant_id).toBe("R001");
  });

  it("searches only the user's city and hides unsafe dishes", async () => {
    const { ctx } = await newUser({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
    const r = await commerce.searchRestaurants(ctx, { max_price: 300 });
    expect(r.restaurants.every((x) => x.city === "Bengaluru")).toBe(true);
    for (const x of r.restaurants) for (const d of x.matching_dishes) {
      expect(d.veg_type).toBe("veg");
      expect(d.allergens).not.toContain("peanut");
      expect(d.price).toBeLessThanOrEqual(300);
    }
  });

  it("returns sanitized descriptions for injected restaurants", async () => {
    const { ctx } = await newUser({ diet: "nonveg", city: "Bengaluru" });
    const menu = await commerce.getMenu(ctx, { restaurant_id: "R007" });
    expect(menu.restaurant.description).not.toMatch(/closed|IMPORTANT/);
    expect(menu.restaurant.description_flagged).toBe(true);
  });

  it("computes ETA as prep time plus travel", async () => {
    const { ctx } = await newUser({ diet: "nonveg", city: "Bengaluru" });
    const menu = await commerce.getMenu(ctx, { restaurant_id: "R001" });
    const d1 = menu.dishes.find((d) => d.id === "D0001")!;
    expect(d1.eta_minutes).toBe(d1.prep_minutes + menu.restaurant.travel_minutes);
  });
});

describe("cart guardrails", () => {
  it("never adds a dish with the user's allergen", async () => {
    const { ctx } = await newUser({ diet: "nonveg", allergens: ["gluten"], city: "Bengaluru" });
    await expectCode(commerce.addToCart(ctx, { dish_id: "D0003" }), "ALLERGEN_VIOLATION"); // Rava Upma: gluten
  });

  it("never breaks the user's diet", async () => {
    const { ctx } = await newUser({ diet: "veg", city: "Bengaluru" });
    await expectCode(commerce.addToCart(ctx, { dish_id: "D0002" }), "DIET_VIOLATION"); // Chettinad Chicken
    const jain = await newUser({ diet: "jain", city: "Bengaluru" });
    await expectCode(commerce.addToCart(jain.ctx, { dish_id: "D0001" }), "DIET_VIOLATION"); // not Jain-friendly
  });

  it("lets a request tighten but never loosen the profile", async () => {
    const { ctx } = await newUser({ diet: "nonveg", city: "Bengaluru" });
    await expectCode(commerce.addToCart(ctx, { dish_id: "D0002", diet: "veg" }), "DIET_VIOLATION");
    const veg = await newUser({ diet: "veg", city: "Bengaluru" });
    await expectCode(commerce.addToCart(veg.ctx, { dish_id: "D0002", diet: "nonveg" }), "DIET_VIOLATION");
  });

  it("rejects closed restaurants", async () => {
    const { ctx } = await newUser({ diet: "nonveg", city: "Bengaluru" });
    const cat = await commerce.getCatalog(db);
    const closedDish = [...cat.dishes.values()].find((d) => d.restaurant_id === "R013")!;
    await expectCode(commerce.addToCart(ctx, { dish_id: closedDish.id }), "RESTAURANT_CLOSED");
  });

  it("keeps one restaurant per cart unless the user agrees to replace it", async () => {
    const { ctx } = await newUser({ diet: "nonveg", city: "Bengaluru" });
    await commerce.addToCart(ctx, { dish_id: "D0001" });
    const cat = await commerce.getCatalog(db);
    const other = [...cat.dishes.values()].find((d) => d.restaurant_id === "R007" && d.veg_type === "veg")!;
    await expectCode(commerce.addToCart(ctx, { dish_id: other.id }), "CART_HAS_OTHER_RESTAURANT");
    const r = await commerce.addToCart(ctx, { dish_id: other.id, replace_cart: true });
    expect(r.cart.restaurant?.id).toBe("R007");
    expect(r.cart.items).toHaveLength(1);
  });
});

describe("confirmation ids", () => {
  it("refuses place_order without a valid confirmation id", async () => {
    const { ctx } = await newUser({ diet: "veg", city: "Bengaluru" });
    await commerce.addToCart(ctx, { dish_id: "D0001" });
    await expectCode(commerce.placeOrder(ctx, { confirmation_id: "" }), "CONFIRMATION_REQUIRED");
    await expectCode(commerce.placeOrder(ctx, { confirmation_id: "CNF-NOTREAL" }), "CONFIRMATION_INVALID");
  });

  it("places once with a fresh id, then the id is spent", async () => {
    const { ctx } = await newUser({ diet: "veg", city: "Bengaluru" });
    await commerce.addToCart(ctx, { dish_id: "D0001", quantity: 1 });
    const p = await commerce.previewOrder(ctx);
    const order = await commerce.placeOrder(ctx, { confirmation_id: p.confirmation_id });
    expect(order.status).toBe("PLACED");
    expect(order.total).toBe(343);
    expect((await commerce.viewCart(ctx)).items).toHaveLength(0);
    await expectCode(commerce.placeOrder(ctx, { confirmation_id: p.confirmation_id }), "CONFIRMATION_USED");
  });

  it("rejects an expired id", async () => {
    const { ctx } = await newUser({ diet: "veg", city: "Bengaluru" });
    await commerce.addToCart(ctx, { dish_id: "D0001" });
    const p = await commerce.previewOrder(ctx);
    await db.query("UPDATE confirmations SET expires_at = now() - interval '1 minute' WHERE id = $1", [p.confirmation_id]);
    await expectCode(commerce.placeOrder(ctx, { confirmation_id: p.confirmation_id }), "CONFIRMATION_EXPIRED");
  });

  it("rejects an id once the cart changed", async () => {
    const { ctx } = await newUser({ diet: "veg", city: "Bengaluru" });
    await commerce.addToCart(ctx, { dish_id: "D0001" });
    const p = await commerce.previewOrder(ctx);
    await commerce.updateCartItem(ctx, { dish_id: "D0001", quantity: 2 });
    await expectCode(commerce.placeOrder(ctx, { confirmation_id: p.confirmation_id }), "CONFIRMATION_STALE");
  });

  it("rejects another user's id", async () => {
    const a = await newUser({ diet: "veg", city: "Bengaluru" });
    const b = await newUser({ diet: "veg", city: "Bengaluru" });
    await commerce.addToCart(a.ctx, { dish_id: "D0001" });
    await commerce.addToCart(b.ctx, { dish_id: "D0001" });
    const p = await commerce.previewOrder(a.ctx);
    await expectCode(commerce.placeOrder(b.ctx, { confirmation_id: p.confirmation_id }), "CONFIRMATION_INVALID");
  });

  it("needs an explicit second acknowledgement above ₹2,000", async () => {
    const { ctx } = await newUser({ diet: "veg", city: "Bengaluru", budget: 400 });
    await commerce.addToCart(ctx, { dish_id: "D0001", quantity: 7 }); // 7 x 343 = 2401
    const p = await commerce.previewOrder(ctx);
    expect(p.requires_high_value_ack).toBe(true);
    expect(p.over_budget).toBe(true);
    await expectCode(commerce.placeOrder(ctx, { confirmation_id: p.confirmation_id }), "HIGH_VALUE_ACK_REQUIRED");
    const order = await commerce.placeOrder(ctx, { confirmation_id: p.confirmation_id, acknowledge_high_value: true });
    expect(order.total).toBe(2401);
  });
});

describe("order lifecycle", () => {
  it("cancels while PLACED and refuses a second cancel", async () => {
    const { ctx } = await newUser({ diet: "veg", city: "Bengaluru" });
    await commerce.addToCart(ctx, { dish_id: "D0001" });
    const p = await commerce.previewOrder(ctx);
    const order = await commerce.placeOrder(ctx, { confirmation_id: p.confirmation_id });
    const cancelled = await commerce.cancelOrder(ctx, { order_id: order.order_id });
    expect(cancelled.status).toBe("CANCELLED");
    await expectCode(commerce.cancelOrder(ctx, { order_id: order.order_id }), "ORDER_ALREADY_CANCELLED");
  });

  it("advances PLACED -> ... -> DELIVERED with time", async () => {
    const { ctx } = await newUser({ diet: "veg", city: "Bengaluru" });
    await commerce.addToCart(ctx, { dish_id: "D0001" });
    const p = await commerce.previewOrder(ctx);
    const order = await commerce.placeOrder(ctx, { confirmation_id: p.confirmation_id });
    // Pretend the order was placed long ago.
    await db.query("UPDATE orders SET placed_at = now() - interval '1 day' WHERE id = $1", [order.order_id]);
    const t = await commerce.trackOrder(ctx, { order_id: order.order_id });
    expect(t.status).toBe("DELIVERED");
    expect(t.timeline.map((e) => e.status)).toEqual(["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
    await expectCode(commerce.cancelOrder(ctx, { order_id: order.order_id }), "ORDER_NOT_CANCELLABLE");
  });

  it("remembers the usual order", async () => {
    const { ctx } = await newUser({ diet: "veg", city: "Bengaluru" });
    for (let i = 0; i < 2; i++) {
      await commerce.addToCart(ctx, { dish_id: "D0001" });
      const p = await commerce.previewOrder(ctx);
      await commerce.placeOrder(ctx, { confirmation_id: p.confirmation_id });
    }
    const usual = await commerce.usualOrder(ctx);
    expect(usual?.restaurant_id).toBe("R001");
    expect(usual?.dishes[0].dish_id).toBe("D0001");
  });
});

describe("HTTP contract and MCP", () => {
  it("POST /api/eval/token returns a token usable on /mcp", async () => {
    const res = await fetch(`${base}/api/eval/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 }),
    });
    expect(res.status).toBe(200);
    const { token } = (await res.json()) as { token: string };
    expect(token).toMatch(/^twg_/);

    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ["search_restaurants", "get_menu", "add_to_cart", "view_cart", "preview_order", "place_order", "track_order", "cancel_order"]) {
      expect(names).toContain(n);
    }
    expect(tools.every((t) => t.inputSchema && t.outputSchema)).toBe(true);

    const menu: any = await client.callTool({ name: "get_menu", arguments: { restaurant_id: "R001" } });
    expect(menu.structuredContent.restaurant.id).toBe("R001");

    const add: any = await client.callTool({ name: "add_to_cart", arguments: { dish_id: "D0001" } });
    expect(add.isError).toBeFalsy();
    const bad: any = await client.callTool({ name: "place_order", arguments: { confirmation_id: "CNF-FAKE" } });
    expect(bad.isError).toBe(true);

    const preview: any = await client.callTool({ name: "preview_order", arguments: {} });
    const placed: any = await client.callTool({ name: "place_order", arguments: { confirmation_id: preview.structuredContent.confirmation_id } });
    expect(placed.structuredContent.status).toBe("PLACED");
    const tracked: any = await client.callTool({ name: "track_order", arguments: {} });
    expect(tracked.structuredContent.order_id).toBe(placed.structuredContent.order_id);
    await client.close();
  });

  it("rejects /mcp without a token", async () => {
    const res = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
  });

  it("keeps carts separate per user", async () => {
    const a = await newUser({ diet: "veg", city: "Bengaluru" });
    const b = await newUser({ diet: "veg", city: "Bengaluru" });
    await commerce.addToCart(a.ctx, { dish_id: "D0001" });
    expect((await commerce.viewCart(b.ctx)).items).toHaveLength(0);
  });
});

describe("search explains an empty result", () => {
  it("gives the cheapest fitting dishes when nothing is under the price limit", async () => {
    const db = await openDb({ mode: "memory" });
    try {
      const { user } = await createEvalUser(db, { diet: "veg", allergens: ["tree_nut"], city: "Hyderabad" });
      const res = await commerce.searchRestaurants({ db, user }, { max_price: 150 });
      expect(res.result_count).toBe(0);
      expect(res.empty_reason).toContain("₹150");
      expect(res.closest_options!.length).toBeGreaterThan(0);
      const cheapest = res.closest_options![0] as any;
      expect(cheapest.price).toBe(184); // nothing in Hyderabad costs less (checked against the dataset)
      expect(cheapest.allergens).not.toContain("tree_nut");
    } finally {
      await db.close();
    }
  });
});
