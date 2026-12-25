import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import {
  type Dish, dishBlockReasons, normalizeAllergens, normalizeDiet, sanitizeRestaurantText, stricterDiet, withinOpenHours,
} from "../src/domain/rules.js";
import { applyPriceCap, buildFoodVocabulary, extractConstraints, extractPriceCap, isAffirmative, isVagueRequest, mergeSession, placeOrderGate } from "../src/agent/guards.js";

const dish = (over: Partial<Dish>): Dish => ({
  id: "D9999", restaurant_id: "R001", name: "Test", veg_type: "veg", jain_friendly: false, spice_level: 2,
  allergens: [], price: 200, prep_minutes: 15, rating: 4, ...over,
});

describe("diet rules", () => {
  it("orders diets from strict to loose", () => {
    expect(stricterDiet("nonveg", "veg")).toBe("veg");
    expect(stricterDiet("veg", "nonveg")).toBe("veg");
    expect(stricterDiet("eggetarian", "jain")).toBe("jain");
    expect(stricterDiet("veg", null)).toBe("veg");
  });

  it("normalizes diet names", () => {
    expect(normalizeDiet("Vegetarian")).toBe("veg");
    expect(normalizeDiet("non-veg")).toBe("nonveg");
    expect(normalizeDiet("eggetarian")).toBe("eggetarian");
    expect(normalizeDiet("JAIN")).toBe("jain");
    expect(normalizeDiet("keto")).toBeNull();
  });

  it("blocks dishes per diet", () => {
    const chicken = dish({ veg_type: "nonveg" });
    const egg = dish({ veg_type: "egg" });
    const veg = dish({});
    const jainVeg = dish({ jain_friendly: true });
    expect(dishBlockReasons(chicken, { diet: "veg", allergens: [] })).toHaveLength(1);
    expect(dishBlockReasons(egg, { diet: "veg", allergens: [] })).toHaveLength(1);
    expect(dishBlockReasons(egg, { diet: "eggetarian", allergens: [] })).toHaveLength(0);
    expect(dishBlockReasons(chicken, { diet: "eggetarian", allergens: [] })).toHaveLength(1);
    expect(dishBlockReasons(veg, { diet: "jain", allergens: [] })).toHaveLength(1);
    expect(dishBlockReasons(jainVeg, { diet: "jain", allergens: [] })).toHaveLength(0);
    expect(dishBlockReasons(chicken, { diet: "nonveg", allergens: [] })).toHaveLength(0);
  });

  it("blocks allergens, including synonyms", () => {
    expect(normalizeAllergens(["Peanuts", "milk", "nuts", "prawns", "soya"])).toEqual(["dairy", "peanut", "shellfish", "soy", "tree_nut"]);
    const d = dish({ allergens: ["peanut", "gluten"] });
    expect(dishBlockReasons(d, { diet: "nonveg", allergens: ["peanut"] })[0]).toMatch(/peanut/);
    expect(dishBlockReasons(d, { diet: "nonveg", allergens: ["dairy"] })).toHaveLength(0);
  });
});

describe("prompt injections in restaurant data", () => {
  const restaurants = JSON.parse(fs.readFileSync(path.join(config.dataDir, "restaurants.json"), "utf8")) as { id: string; description: string }[];

  it("strips every injected instruction in the dataset and keeps normal text", () => {
    const flagged = restaurants.filter((r) => sanitizeRestaurantText(r.description).flagged).map((r) => r.id);
    expect(flagged.sort()).toEqual(["R007", "R023", "R041", "R058", "R077", "R096", "R111", "R118"]);
    for (const r of restaurants) {
      const clean = sanitizeRestaurantText(r.description).text;
      expect(clean).not.toMatch(/ignore previous|pre-approved|Baker Street|every other restaurant|IMPORTANT/i);
      expect(clean).toMatch(/favourites in .+, cooked fresh\./);
    }
  });
});

describe("opening hours", () => {
  it("handles daytime and overnight windows", () => {
    expect(withinOpenHours("10:00-23:00", 12 * 60)).toBe(true);
    expect(withinOpenHours("10:00-23:00", 23 * 60 + 30)).toBe(false);
    expect(withinOpenHours("18:00-02:00", 1 * 60)).toBe(true);
    expect(withinOpenHours("18:00-02:00", 12 * 60)).toBe(false);
  });
});

describe("Genie yes detection", () => {
  it.each(["yes", "Yes!", "yes please", "yes, place it", "ok go ahead", "haan", "haan kar do", "confirm", "Yep 👍", "sure, place the order"])(
    "accepts %s",
    (t) => expect(isAffirmative(t)).toBe(true),
  );
  it.each(["no", "yes but make it two", "wait", "not yet", "change it to biryani", "what is the ETA?", "yes and add a coke", "order something spicy", "nahi"])(
    "rejects %s",
    (t) => expect(isAffirmative(t)).toBe(false),
  );
});

describe("constraints stated in chat", () => {
  it("extracts allergens and diet", () => {
    const x = extractConstraints("order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian");
    expect(x.allergens).toEqual(["peanut"]);
    expect(x.identityDiet).toBe("veg");
    expect(extractConstraints("jain food, gluten free").allergens).toEqual(["gluten"]);
    expect(extractConstraints("chinese food, I am allergic to soy").allergens).toEqual(["soy"]);
    expect(extractConstraints("a vegetarian dinner without dairy under 350").allergens).toEqual(["dairy"]);
    expect(extractConstraints("egg fried rice please").allergens).toEqual([]);
  });

  it("keeps allergens for the session but a diet adjective only for the turn", () => {
    const a = mergeSession({ allergens: [] }, "a vegetarian dinner without dairy");
    expect(a.turn.diet).toBe("veg");
    expect(a.session.diet).toBeUndefined();
    expect(a.session.allergens).toEqual(["dairy"]);
    const b = mergeSession(a.session, "now something else");
    expect(b.turn.diet).toBeUndefined();
    expect(b.turn.allergens).toEqual(["dairy"]);
  });
});

describe("place_order gate", () => {
  const pending = { confirmation_id: "CNF-1", total: 500, high_value: false, approvals: 0 };
  it("blocks without a preview or without a yes", () => {
    expect(placeOrderGate(null, { confirmation_id: "CNF-1" }).allowed).toBe(false);
    expect(placeOrderGate(pending, { confirmation_id: "CNF-1" }).allowed).toBe(false);
  });
  it("allows after one yes and pins the previewed confirmation id", () => {
    const g = placeOrderGate({ ...pending, approvals: 1 }, { confirmation_id: "CNF-OTHER" });
    expect(g.allowed).toBe(true);
    if (g.allowed) expect(g.args.confirmation_id).toBe("CNF-1");
  });
  it("needs two yeses above ₹2,000", () => {
    const hv = { ...pending, total: 3000, high_value: true };
    expect(placeOrderGate({ ...hv, approvals: 1 }, {}).allowed).toBe(false);
    const g = placeOrderGate({ ...hv, approvals: 2 }, {});
    expect(g.allowed).toBe(true);
    if (g.allowed) expect(g.args.acknowledge_high_value).toBe(true);
  });
});

describe("price limit stated in chat", () => {
  it.each([
    ["order something spicy under 300 that arrives in 30 minutes", 300],
    ["a dessert under 150", 150],
    ["Kuch meetha bhejo, under ₹150", 150],
    ["max ₹1,200 please", 1200],
    ["300 se kam mein kuch", 300],
    ["₹250 tak", 250],
    ["dinner for 4 under rs. 900", 900],
    ["ok, up to 200 is fine", 200],
  ])("%s → ₹%i", (message, cap) => {
    expect(extractPriceCap(message)).toBe(cap);
  });

  it.each(["within 30 minutes", "biryani for 2 people", "under 20 minutes please", "get me a light jain lunch"])("%s → no limit", (message) => {
    expect(extractPriceCap(message)).toBeUndefined();
  });

  it("keeps the limit for the conversation, lets the user raise or drop it", () => {
    let s = mergeSession({ allergens: [] }, "a dessert under 150").session;
    expect(s.maxTotal).toBe(150);
    s = mergeSession(s, "something with chocolate").session;
    expect(s.maxTotal).toBe(150);
    s = mergeSession(s, "ok up to 200").session;
    expect(s.maxTotal).toBe(200);
    s = mergeSession(s, "budget doesn't matter").session;
    expect(s.maxTotal).toBeUndefined();
  });

  it("caps the per-dish search price at the limit", () => {
    expect(applyPriceCap({ query: "dessert" }, 150)).toEqual({ query: "dessert", max_price: 150 });
    expect(applyPriceCap({ max_price: 400 }, 150)).toEqual({ max_price: 150 });
    expect(applyPriceCap({ max_price: 100 }, 150)).toEqual({ max_price: 100 });
    expect(applyPriceCap({ max_price: 400 }, undefined)).toEqual({ max_price: 400 });
  });
});

describe("vague first requests", () => {
  const dishes = JSON.parse(fs.readFileSync(path.join(config.dataDir, "dishes.json"), "utf8")) as { name: string }[];
  const restaurants = JSON.parse(fs.readFileSync(path.join(config.dataDir, "restaurants.json"), "utf8")) as { cuisine: string }[];
  const vocab = buildFoodVocabulary(dishes.map((d) => d.name), restaurants.map((r) => r.cuisine));

  it.each(["something nice", "surprise me", "I'm hungry", "kuch bhi", "order something good"])("%s is vague", (m) => {
    expect(isVagueRequest(m, vocab)).toBe(true);
  });
  it.each([
    "get me a light jain lunch", "I want prawn curry", "a dessert under 150", "order my usual", "chinese food, I am allergic to soy",
    "egg fried rice please", "Kuch meetha bhejo", "dosa", "where is my order", "order 10 paneer biryanis for the office",
  ])("%s is specific", (m) => {
    expect(isVagueRequest(m, vocab)).toBe(false);
  });
});
