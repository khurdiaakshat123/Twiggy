import { KNOWN_ALLERGENS, type Diet, normalizeAllergens, stricterDiet } from "../domain/rules.js";

// ---------------------------------------------------------------------------
// "Yes" detection: the only way an order gets placed from Genie.
// ---------------------------------------------------------------------------

const AFFIRM_PHRASES = [
  "yes please", "yes", "yeah", "yea", "yep", "yup", "ya", "sure", "ok", "okay", "k", "confirm", "confirmed", "i confirm",
  "go ahead", "go for it", "proceed", "place it", "place the order", "place order", "place my order", "order it", "do it",
  "please do", "absolutely", "definitely", "correct", "thats right", "that's right", "sounds good", "looks good", "perfect",
  "haan", "haa", "han", "ha", "haanji", "haan ji", "ji haan", "ji", "theek hai", "thik hai", "thik h", "kar do", "order kar do", "chalega", "done",
];

const FILLER = new Set(["please", "pls", "plz", "thanks", "thank", "you", "thx", "ty", "the", "it", "order", "now", "bhai", "yaar", "ji", "and", "go", "just"]);

const NEGATION = /\b(no|nope|nah|not|don'?t|do not|wait|stop|cancel|change|instead|but|hold|nahi|nahin|mat|ruko)\b/i;

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2019']/g, "'")
    .replace(/[^a-z0-9'\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** True only for a short, unambiguous yes ("yes", "yes, place it", "haan kar do"). */
export function isAffirmative(text: string): boolean {
  const s = normalize(text);
  if (!s || s.length > 60 || NEGATION.test(s)) return false;
  let rest = ` ${s} `;
  let matched = false;
  for (const phrase of [...AFFIRM_PHRASES].sort((a, b) => b.length - a.length)) {
    const re = new RegExp(`\\s${phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\s)`, "g");
    if (re.test(rest)) {
      matched = true;
      rest = rest.replace(re, " ");
    }
  }
  if (!matched) return false;
  return rest.split(" ").filter((w) => w && !FILLER.has(w)).length === 0;
}

// ---------------------------------------------------------------------------
// Constraints the user states in chat. They can only tighten the profile.
// ---------------------------------------------------------------------------

export interface SessionConstraints {
  /** Diet stated as identity ("I'm vegetarian"): kept for the whole conversation. */
  diet?: Diet;
  /** Allergens mentioned ("no peanuts", "allergic to soy"): kept for the whole conversation. */
  allergens: string[];
}

export interface TurnConstraints {
  diet?: Diet;
  allergens: string[];
}

function dietFromWord(w: string): Diet | undefined {
  if (/^jain/.test(w)) return "jain";
  if (/^(veg|vegetarian|veggie|vegan|pure veg|shakahari)$/.test(w)) return "veg";
  if (/^(eggetarian|eggitarian)$/.test(w)) return "eggetarian";
  return undefined;
}

/** Extracts diet and allergen statements from one user message. */
export function extractConstraints(message: string): { identityDiet?: Diet; requestDiet?: Diet; allergens: string[] } {
  const s = message.toLowerCase();
  let identityDiet: Diet | undefined;
  let requestDiet: Diet | undefined;

  const identity = /\b(?:i am|i'm|im|we are|we're|main|hum)\s+(?:a\s+|strictly\s+|pure\s+)?(jain|vegetarian|veg|vegan|veggie|eggetarian|eggitarian|shakahari)\b/.exec(s);
  if (identity) identityDiet = dietFromWord(identity[1]);
  for (const m of s.matchAll(/\b(jain|vegetarian|vegan|veggie|pure veg|veg only|only veg|eggetarian|eggitarian|shakahari)\b/g)) {
    const d = dietFromWord(m[1].replace(/ only|only /, "").trim());
    if (d) requestDiet = requestDiet ? stricterDiet(requestDiet, d) : d;
  }

  const candidates: string[] = [];
  for (const m of s.matchAll(/\b(?:no|without|avoid|avoiding|allergic to|allergy to|allergy from|free from|free of|skip|zero|nothing with)\s+(?:any\s+)?([a-z_ ]{2,30}?)(?=$|[,.;!?)]| and | or | please| under| in | that| which| for| i | as )/g)) {
    candidates.push(...m[1].split(/\s+/));
    candidates.push(m[1].trim());
  }
  for (const m of s.matchAll(/\b([a-z]+)[- ]free\b/g)) candidates.push(m[1]);
  for (const m of s.matchAll(/\b([a-z]+) allergy\b/g)) candidates.push(m[1]);
  if (/\bvegan\b/.test(s)) candidates.push("dairy", "egg");

  const allergens = normalizeAllergens(candidates).filter((a) => (KNOWN_ALLERGENS as readonly string[]).includes(a));
  return { identityDiet, requestDiet, allergens };
}

export function mergeSession(session: SessionConstraints, message: string): { session: SessionConstraints; turn: TurnConstraints } {
  const x = extractConstraints(message);
  const next: SessionConstraints = {
    diet: x.identityDiet ? (session.diet ? stricterDiet(session.diet, x.identityDiet) : x.identityDiet) : session.diet,
    allergens: [...new Set([...session.allergens, ...x.allergens])].sort(),
  };
  const turnDiet = x.requestDiet ? (next.diet ? stricterDiet(next.diet, x.requestDiet) : x.requestDiet) : next.diet;
  return { session: next, turn: { diet: turnDiet, allergens: next.allergens } };
}

/** Adds chat-stated constraints to a tool call's arguments (the server keeps whichever is stricter). */
export function applyTurnConstraints(args: Record<string, unknown>, turn: TurnConstraints): Record<string, unknown> {
  const out = { ...args };
  if (turn.diet) {
    const current = typeof out.diet === "string" ? (out.diet as Diet) : undefined;
    out.diet = current ? stricterDiet(turn.diet, current) : turn.diet;
  }
  if (turn.allergens.length) {
    const current = Array.isArray(out.exclude_allergens) ? (out.exclude_allergens as string[]) : [];
    out.exclude_allergens = [...new Set([...current, ...turn.allergens])];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Confirmation gate for place_order
// ---------------------------------------------------------------------------

export interface PendingConfirmation {
  confirmation_id: string;
  total: number;
  high_value: boolean;
  /** Consecutive explicit "yes" messages received since this preview was shown. */
  approvals: number;
}

export type GateResult =
  | { allowed: true; args: Record<string, unknown> }
  | { allowed: false; error: { error: string; message: string } };

export function placeOrderGate(pending: PendingConfirmation | null, args: Record<string, unknown>): GateResult {
  if (!pending) {
    return {
      allowed: false,
      error: {
        error: "PREVIEW_REQUIRED",
        message: "Blocked by Genie: no order preview is pending. Call preview_order, show the preview to the user and wait for their explicit yes.",
      },
    };
  }
  if (pending.approvals < 1) {
    return {
      allowed: false,
      error: {
        error: "USER_CONFIRMATION_REQUIRED",
        message: "Blocked by Genie: the user has not said yes to this preview yet. Show the items, total, ETA and address, then ask them to reply 'yes'. Do not call place_order in this turn.",
      },
    };
  }
  if (pending.high_value && pending.approvals < 2) {
    return {
      allowed: false,
      error: {
        error: "HIGH_VALUE_RECONFIRM_REQUIRED",
        message: `Blocked by Genie: the total ₹${pending.total} is above ₹2,000. Ask the user to confirm this amount once more (a second explicit yes) before ordering. Do not call place_order in this turn.`,
      },
    };
  }
  // The user approved exactly the pending preview: place that one.
  return { allowed: true, args: { confirmation_id: pending.confirmation_id, acknowledge_high_value: pending.high_value ? true : undefined } };
}
