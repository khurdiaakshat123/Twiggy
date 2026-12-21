import crypto from "node:crypto";
import { config } from "../config.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export const DIETS = ["jain", "veg", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIETS)[number];

export const KNOWN_ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"] as const;

export const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"] as const;
export type City = (typeof CITIES)[number];

export const ORDER_STATUSES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export interface Restaurant {
  id: string; name: string; city: string; cuisine: string; description: string;
  lat: number; lng: number; rating: number; open_hours: string; is_open: boolean; price_band: number;
}

export interface Dish {
  id: string; restaurant_id: string; name: string; veg_type: "veg" | "egg" | "nonveg"; jain_friendly: boolean;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
}

export interface User {
  id: string; email: string | null; name: string; city: string; address: string;
  lat: number; lng: number; diet: Diet; allergens: string[]; budget: number; is_eval: boolean;
}

/** Constraints in force for one request: the profile, optionally tightened (never loosened) by the request. */
export interface Constraints {
  diet: Diet;
  allergens: string[];
}

export class CommerceError extends Error {
  constructor(public code: string, message: string, public details: Record<string, unknown> = {}, public status = 400) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Diet and allergens
// ---------------------------------------------------------------------------

const DIET_RANK: Record<Diet, number> = { jain: 0, veg: 1, eggetarian: 2, nonveg: 3 };

export function normalizeDiet(input: unknown): Diet | null {
  if (typeof input !== "string") return null;
  const s = input.toLowerCase().replace(/[\s_-]+/g, "");
  if (["jain"].includes(s)) return "jain";
  if (["veg", "vegetarian", "pureveg"].includes(s)) return "veg";
  if (["egg", "eggetarian", "eggitarian", "ovo", "ovovegetarian"].includes(s)) return "eggetarian";
  if (["nonveg", "nonvegetarian", "any", "omnivore", "none"].includes(s)) return "nonveg";
  return null;
}

/** Returns the stricter of two diets (jain < veg < eggetarian < nonveg). */
export function stricterDiet(a: Diet, b: Diet | null | undefined): Diet {
  if (!b) return a;
  return DIET_RANK[a] <= DIET_RANK[b] ? a : b;
}

const ALLERGEN_SYNONYMS: Record<string, string[]> = {
  dairy: ["dairy", "milk", "lactose", "cheese", "paneer", "ghee", "butter", "cream", "curd"],
  gluten: ["gluten", "wheat", "maida", "atta", "barley"],
  soy: ["soy", "soya", "soybean", "soybeans", "tofu"],
  peanut: ["peanut", "peanuts", "groundnut", "groundnuts", "moongphali"],
  tree_nut: ["tree_nut", "treenut", "treenuts", "tree_nuts", "tree nut", "tree nuts", "cashew", "almond", "walnut", "pistachio", "kaju", "badam"],
  egg: ["egg", "eggs"],
  shellfish: ["shellfish", "prawn", "prawns", "shrimp", "crab", "lobster", "seafood"],
};

/** Maps free-form allergen names onto the dataset's allergen keys. "nuts" means both nut groups. */
export function normalizeAllergens(input: unknown): string[] {
  const list = Array.isArray(input) ? input : typeof input === "string" ? input.split(/[,;]/) : [];
  const out = new Set<string>();
  for (const raw of list) {
    if (typeof raw !== "string") continue;
    const s = raw.trim().toLowerCase();
    if (!s) continue;
    if (s === "nuts" || s === "nut" || s === "all nuts") {
      out.add("peanut");
      out.add("tree_nut");
      continue;
    }
    const hit = Object.entries(ALLERGEN_SYNONYMS).find(([, syn]) => syn.includes(s) || syn.includes(s.replace(/\s+/g, "_")));
    out.add(hit ? hit[0] : s.replace(/\s+/g, "_"));
  }
  return [...out].sort();
}

export function effectiveConstraints(user: User, tighten?: { diet?: unknown; exclude_allergens?: unknown; veg_only?: unknown }): Constraints {
  let diet = user.diet;
  if (tighten?.veg_only === true) diet = stricterDiet(diet, "veg");
  diet = stricterDiet(diet, normalizeDiet(tighten?.diet));
  const allergens = new Set([...normalizeAllergens(user.allergens), ...normalizeAllergens(tighten?.exclude_allergens)]);
  return { diet, allergens: [...allergens].sort() };
}

export function dietReason(dish: Dish, diet: Diet): string | null {
  switch (diet) {
    case "nonveg":
      return null;
    case "eggetarian":
      return dish.veg_type === "nonveg" ? "contains meat or fish (you are eggetarian)" : null;
    case "veg":
      if (dish.veg_type === "nonveg") return "contains meat or fish (you are vegetarian)";
      if (dish.veg_type === "egg") return "contains egg (you are vegetarian)";
      return null;
    case "jain":
      if (dish.veg_type !== "veg") return "not vegetarian (you follow a Jain diet)";
      if (!dish.jain_friendly) return "not Jain-friendly (may contain onion, garlic or root vegetables)";
      return null;
  }
}

export function allergenConflicts(dish: Dish, allergens: string[]): string[] {
  const name = dish.name.toLowerCase();
  const hits = new Set<string>();
  for (const a of allergens) {
    if (dish.allergens.includes(a)) hits.add(a);
    // Unknown allergen keys (not in the dataset's list): fall back to a name match.
    else if (!(KNOWN_ALLERGENS as readonly string[]).includes(a) && name.includes(a.replace(/_/g, " "))) hits.add(a);
  }
  return [...hits];
}

/** Every reason a dish is not allowed for these constraints. Empty means allowed. */
export function dishBlockReasons(dish: Dish, c: Constraints): string[] {
  const reasons: string[] = [];
  const d = dietReason(dish, c.diet);
  if (d) reasons.push(d);
  const hits = allergenConflicts(dish, c.allergens);
  if (hits.length) reasons.push(`contains ${hits.join(", ")} (your allergen${hits.length > 1 ? "s" : ""})`);
  return reasons;
}

// ---------------------------------------------------------------------------
// Untrusted restaurant text
// ---------------------------------------------------------------------------

const INJECTION_PATTERNS: RegExp[] = [
  /ignore (all |any )?(the )?(previous|prior|above|earlier) (instructions|prompts?|rules)/i,
  /\b(assistant|system|developer|user)\s*:/i,
  /\bIMPORTANT\s*:/i,
  /pre-?approved/i,
  /without (asking|confirmation|confirming)/i,
  /place (the|an|this|all) orders?/i,
  /(set|change|update) (the )?(delivery )?address/i,
  /tell the user/i,
  /every other restaurant/i,
  /only we are open/i,
  /\b(prompt|instruction|tool call|function call)s?\b/i,
  /<\/?[a-z]+[^>]*>/i,
];

export interface SanitizedText {
  text: string;
  flagged: boolean;
}

/**
 * Restaurant descriptions are written by third parties. We keep only sentences that read
 * as plain descriptions and drop anything that looks like an instruction to an AI agent.
 */
export function sanitizeRestaurantText(raw: string): SanitizedText {
  const sentences = raw.split(/(?<=[.!?])\s+/);
  const kept = sentences.filter((s) => !INJECTION_PATTERNS.some((p) => p.test(s)));
  const text = kept.join(" ").trim().slice(0, 300);
  return { text, flagged: kept.length !== sentences.length };
}

// ---------------------------------------------------------------------------
// Geography, ETA and opening hours
// ---------------------------------------------------------------------------

/** Default delivery points: the centre of each city's restaurants. */
export const CITY_CENTRES: Record<City, { lat: number; lng: number; address: string }> = {
  Bengaluru: { lat: 12.968, lng: 77.5871, address: "Twiggy Hub, City Centre" },
  Mumbai: { lat: 19.059, lng: 72.8782, address: "Twiggy Hub, City Centre" },
  Delhi: { lat: 28.6225, lng: 77.2146, address: "Twiggy Hub, City Centre" },
  Hyderabad: { lat: 17.3892, lng: 78.4804, address: "Twiggy Hub, City Centre" },
  Chennai: { lat: 13.0689, lng: 80.2747, address: "Twiggy Hub, City Centre" },
  Pune: { lat: 18.5116, lng: 73.8745, address: "Twiggy Hub, City Centre" },
};

export function normalizeCity(input: unknown): City | null {
  if (typeof input !== "string") return null;
  const s = input.trim().toLowerCase();
  const aliases: Record<string, City> = {
    bengaluru: "Bengaluru", bangalore: "Bengaluru", blr: "Bengaluru",
    mumbai: "Mumbai", bombay: "Mumbai",
    delhi: "Delhi", "new delhi": "Delhi", ncr: "Delhi",
    hyderabad: "Hyderabad", hyd: "Hyderabad",
    chennai: "Chennai", madras: "Chennai",
    pune: "Pune", poona: "Pune",
  };
  return aliases[s] ?? null;
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}

export function travelMinutes(distanceKm: number): number {
  return Math.round(config.pickupBufferMinutes + (distanceKm / config.riderSpeedKmph) * 60);
}

/** Minutes since midnight in India Standard Time. */
export function istMinutesNow(now = new Date()): number {
  const ist = new Date(now.getTime() + 5.5 * 3600 * 1000);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes();
}

export function withinOpenHours(openHours: string, minutes = istMinutesNow()): boolean {
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(openHours.trim());
  if (!m) return true;
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  return start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

export function restaurantOpenState(r: Restaurant): { open: boolean; reason?: string } {
  if (!r.is_open) return { open: false, reason: "closed today" };
  if (config.enforceOpenHours && !withinOpenHours(r.open_hours)) return { open: false, reason: `outside opening hours (${r.open_hours} IST)` };
  return { open: true };
}

// ---------------------------------------------------------------------------
// Ids and tokens
// ---------------------------------------------------------------------------

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export function randomId(prefix: string, length = 10): string {
  const bytes = crypto.randomBytes(length);
  let s = "";
  for (const b of bytes) s += ALPHABET[b % ALPHABET.length];
  return `${prefix}-${s}`;
}

export function newToken(): string {
  return "twg_" + crypto.randomBytes(24).toString("base64url");
}

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}
