import bcrypt from "bcryptjs";
import type { Db, Queryable } from "../db.js";
import {
  CITY_CENTRES, CommerceError, type City, type Diet, type User,
  hashToken, newToken, normalizeAllergens, normalizeCity, normalizeDiet, randomId,
} from "./rules.js";

export type TokenKind = "session" | "mcp" | "eval" | "genie";

function mapUser(row: any): User {
  return {
    id: row.id,
    email: row.email,
    name: row.name ?? "",
    city: row.city,
    address: row.address,
    lat: Number(row.lat),
    lng: Number(row.lng),
    diet: row.diet,
    allergens: row.allergens ?? [],
    budget: Number(row.budget),
    is_eval: !!row.is_eval,
  };
}

export async function getUser(q: Queryable, id: string): Promise<User | null> {
  const [row] = await q.query("SELECT * FROM users WHERE id = $1", [id]);
  return row ? mapUser(row) : null;
}

export interface ProfileInput {
  name?: unknown;
  city?: unknown;
  address?: unknown;
  lat?: unknown;
  lng?: unknown;
  diet?: unknown;
  allergens?: unknown;
  budget?: unknown;
}

interface CleanProfile {
  name: string;
  city: City;
  address: string;
  lat: number;
  lng: number;
  diet: Diet;
  allergens: string[];
  budget: number;
}

/** Validates a profile. Missing fields fall back to `base` (for updates) or to defaults. */
function cleanProfile(input: ProfileInput, base?: User): CleanProfile {
  const city = input.city !== undefined ? normalizeCity(input.city) : ((base?.city as City) ?? "Bengaluru");
  if (!city) throw new CommerceError("INVALID_CITY", `City must be one of: ${Object.keys(CITY_CENTRES).join(", ")}.`);
  const diet = input.diet !== undefined ? normalizeDiet(input.diet) : (base?.diet ?? "veg");
  if (!diet) throw new CommerceError("INVALID_DIET", "Diet must be one of: veg, jain, eggetarian, nonveg.");
  const cityChanged = base && base.city !== city;
  const centre = CITY_CENTRES[city];
  const lat = input.lat !== undefined && input.lat !== null && input.lat !== "" ? Number(input.lat) : cityChanged || !base ? centre.lat : base.lat;
  const lng = input.lng !== undefined && input.lng !== null && input.lng !== "" ? Number(input.lng) : cityChanged || !base ? centre.lng : base.lng;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new CommerceError("INVALID_LOCATION", "lat and lng must be numbers.");
  const address =
    typeof input.address === "string" && input.address.trim()
      ? input.address.trim().slice(0, 200)
      : cityChanged || !base
        ? centre.address
        : base.address;
  const budgetRaw = input.budget !== undefined && input.budget !== null && input.budget !== "" ? Number(input.budget) : (base?.budget ?? 500);
  if (!Number.isFinite(budgetRaw) || budgetRaw <= 0) throw new CommerceError("INVALID_BUDGET", "Budget must be a positive number of rupees.");
  return {
    name: typeof input.name === "string" ? input.name.trim().slice(0, 80) : (base?.name ?? ""),
    city,
    address,
    lat,
    lng,
    diet,
    allergens: input.allergens !== undefined ? normalizeAllergens(input.allergens) : (base?.allergens ?? []),
    budget: Math.round(budgetRaw),
  };
}

export async function createToken(q: Queryable, userId: string, kind: TokenKind, label?: string): Promise<string> {
  const token = newToken();
  await q.query("INSERT INTO tokens (token_hash, user_id, kind, label) VALUES ($1, $2, $3, $4)", [hashToken(token), userId, kind, label ?? null]);
  return token;
}

export async function authenticate(db: Db, token: string | undefined | null): Promise<{ user: User; kind: TokenKind } | null> {
  if (!token) return null;
  const [row] = await db.query<{ user_id: string; kind: TokenKind }>("SELECT user_id, kind FROM tokens WHERE token_hash = $1", [hashToken(token)]);
  if (!row) return null;
  const user = await getUser(db, row.user_id);
  if (!user) return null;
  db.query("UPDATE tokens SET last_used_at = now() WHERE token_hash = $1", [hashToken(token)]).catch(() => undefined);
  return { user, kind: row.kind };
}

export async function revokeToken(db: Db, token: string) {
  await db.query("DELETE FROM tokens WHERE token_hash = $1", [hashToken(token)]);
}

async function insertUser(q: Queryable, p: CleanProfile, extra: { email?: string | null; password_hash?: string | null; is_eval?: boolean }): Promise<User> {
  const id = randomId("U", 10);
  await q.query(
    `INSERT INTO users (id, email, password_hash, name, city, address, lat, lng, diet, allergens, budget, is_eval)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [id, extra.email ?? null, extra.password_hash ?? null, p.name, p.city, p.address, p.lat, p.lng, p.diet, p.allergens, p.budget, !!extra.is_eval],
  );
  return (await getUser(q, id))!;
}

export async function signup(db: Db, input: ProfileInput & { email?: unknown; password?: unknown }) {
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  const password = typeof input.password === "string" ? input.password : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new CommerceError("INVALID_EMAIL", "Enter a valid email address.");
  if (password.length < 6) throw new CommerceError("WEAK_PASSWORD", "Password must be at least 6 characters.");
  const profile = cleanProfile(input);
  const [exists] = await db.query("SELECT 1 FROM users WHERE email = $1", [email]);
  if (exists) throw new CommerceError("EMAIL_TAKEN", "An account with this email already exists. Log in instead.", {}, 409);
  const user = await insertUser(db, profile, { email, password_hash: await bcrypt.hash(password, 10) });
  const token = await createToken(db, user.id, "session");
  return { token, user };
}

export async function login(db: Db, input: { email?: unknown; password?: unknown }) {
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  const password = typeof input.password === "string" ? input.password : "";
  const [row] = await db.query("SELECT * FROM users WHERE email = $1", [email]);
  if (!row || !row.password_hash || !(await bcrypt.compare(password, row.password_hash))) {
    throw new CommerceError("INVALID_LOGIN", "Wrong email or password.", {}, 401);
  }
  const token = await createToken(db, row.id, "session");
  return { token, user: mapUser(row) };
}

export async function updateProfile(db: Db, user: User, input: ProfileInput): Promise<User> {
  const p = cleanProfile(input, user);
  await db.query(
    "UPDATE users SET name = $2, city = $3, address = $4, lat = $5, lng = $6, diet = $7, allergens = $8, budget = $9 WHERE id = $1",
    [user.id, p.name, p.city, p.address, p.lat, p.lng, p.diet, p.allergens, p.budget],
  );
  // A changed address or diet invalidates pending previews (cart hash includes the address).
  await db.query("UPDATE confirmations SET revoked_at = now() WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL", [user.id]);
  return (await getUser(db, user.id))!;
}

/** POST /api/eval/token: a fresh user with the given profile and a bearer token for /mcp. */
export async function createEvalUser(db: Db, input: ProfileInput & { address?: unknown }) {
  const profile = cleanProfile({ ...input, name: input.name ?? "Eval User" });
  const user = await insertUser(db, profile, { is_eval: true });
  const token = await createToken(db, user.id, "eval");
  return { token, user };
}

export function publicUser(u: User) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    city: u.city,
    address: u.address,
    lat: u.lat,
    lng: u.lng,
    diet: u.diet,
    allergens: u.allergens,
    budget: u.budget,
  };
}
