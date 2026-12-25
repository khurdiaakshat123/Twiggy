import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { PGlite } from "@electric-sql/pglite";
import { config } from "./config.js";

/** Minimal query surface shared by Postgres (pg) and embedded Postgres (PGlite). */
export interface Queryable {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  kind: "postgres" | "pglite";
  exec(sql: string): Promise<void>;
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// Return BIGINT/NUMERIC as numbers from pg (our values are small).
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

function postgresDb(url: string): Db {
  const pool = new pg.Pool({
    connectionString: url,
    ssl: /sslmode=require|neon\.tech|supabase/.test(url) ? { rejectUnauthorized: false } : undefined,
    max: 10,
  });
  // Hosted Postgres (Neon, Supabase) closes idle connections. Without a listener that error
  // would crash the process; the pool drops the dead connection and opens a new one when needed.
  const onLost = (e: Error) => console.warn(`[db] connection lost: ${e.message}`);
  pool.on("error", onLost);
  return {
    kind: "postgres",
    async query(sql, params = []) {
      const r = await pool.query(sql, params as any[]);
      return r.rows;
    },
    async exec(sql) {
      await pool.query(sql);
    },
    async tx(fn) {
      const client = await pool.connect();
      client.on("error", onLost); // the pool's listener doesn't cover checked-out clients
      let broken: Error | undefined;
      try {
        await client.query("BEGIN");
        const out = await fn({
          query: async (sql, params = []) => (await client.query(sql, params as any[])).rows,
        });
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK").catch((err: Error) => {
          broken = err;
        });
        throw e;
      } finally {
        client.removeListener("error", onLost);
        client.release(broken); // a client that can't roll back is discarded, not reused
      }
    },
    async close() {
      await pool.end();
    },
  };
}

function pgliteDb(dir: string | null): Db {
  if (dir) fs.mkdirSync(dir, { recursive: true });
  const lite = dir ? new PGlite(dir) : new PGlite();
  // PGlite serialises queries and transactions internally. Inside tx() only use the
  // Queryable passed to the callback, never the outer db, or the call waits forever.
  return {
    kind: "pglite",
    query: async (sql, params = []) => (await lite.query<any>(sql, params as any[])).rows,
    exec: async (sql) => void (await lite.exec(sql)),
    tx: (fn) =>
      lite.transaction(async (t) =>
        fn({ query: async (sql, params = []) => (await t.query<any>(sql, params as any[])).rows }),
      ),
    close: () => lite.close(),
  };
}

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  city TEXT NOT NULL,
  cuisine TEXT NOT NULL,
  description TEXT NOT NULL,
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  rating REAL NOT NULL,
  open_hours TEXT NOT NULL,
  is_open BOOLEAN NOT NULL,
  price_band INT NOT NULL
);
CREATE INDEX IF NOT EXISTS restaurants_city_idx ON restaurants(city);

CREATE TABLE IF NOT EXISTS dishes (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  name TEXT NOT NULL,
  veg_type TEXT NOT NULL,
  jain_friendly BOOLEAN NOT NULL,
  spice_level INT NOT NULL,
  allergens TEXT[] NOT NULL DEFAULT '{}',
  price INT NOT NULL,
  prep_minutes INT NOT NULL,
  rating REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS dishes_restaurant_idx ON dishes(restaurant_id);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE,
  password_hash TEXT,
  name TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL,
  address TEXT NOT NULL,
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  diet TEXT NOT NULL,
  allergens TEXT[] NOT NULL DEFAULT '{}',
  budget INT NOT NULL DEFAULT 500,
  is_eval BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  label TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS tokens_user_idx ON tokens(user_id);

CREATE TABLE IF NOT EXISTS cart_items (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dish_id TEXT NOT NULL REFERENCES dishes(id),
  quantity INT NOT NULL CHECK (quantity > 0),
  added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, dish_id)
);

CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash TEXT NOT NULL,
  total INT NOT NULL,
  high_value BOOLEAN NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS confirmations_user_idx ON confirmations(user_id);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  items JSONB NOT NULL,
  total INT NOT NULL,
  status TEXT NOT NULL,
  address TEXT NOT NULL,
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  prep_minutes INT NOT NULL,
  travel_minutes INT NOT NULL,
  eta_minutes INT NOT NULL,
  confirmation_id TEXT UNIQUE NOT NULL,
  placed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  cancelled_at TIMESTAMPTZ,
  cancel_reason TEXT
);
CREATE INDEX IF NOT EXISTS orders_user_idx ON orders(user_id);
CREATE INDEX IF NOT EXISTS orders_status_idx ON orders(status);

CREATE TABLE IF NOT EXISTS order_events (
  id SERIAL PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order_idx ON order_events(order_id);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversations_user_idx ON conversations(user_id);
`;

interface RawRestaurant {
  id: string; name: string; city: string; cuisine: string; description: string;
  lat: number; lng: number; rating: number; open_hours: string; is_open: boolean; price_band: number;
}
interface RawDish {
  id: string; restaurant_id: string; name: string; veg_type: string; jain_friendly: boolean;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
}

async function insertBatched(db: Queryable, table: string, cols: string[], rows: unknown[][], batch = 200) {
  for (let i = 0; i < rows.length; i += batch) {
    const chunk = rows.slice(i, i + batch);
    const params: unknown[] = [];
    const values = chunk.map((row) => {
      const ph = row.map((v) => {
        params.push(v);
        return `$${params.length}`;
      });
      return `(${ph.join(",")})`;
    });
    await db.query(`INSERT INTO ${table} (${cols.join(",")}) VALUES ${values.join(",")} ON CONFLICT (id) DO NOTHING`, params);
  }
}

/** Seeds restaurants and dishes from the dataset if the catalogue is empty. Ids are kept verbatim. */
export async function seedCatalog(db: Db, dataDir = config.dataDir): Promise<{ restaurants: number; dishes: number; seeded: boolean }> {
  const [{ n }] = await db.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM restaurants");
  if (n > 0) {
    const [{ d }] = await db.query<{ d: number }>("SELECT COUNT(*)::int AS d FROM dishes");
    return { restaurants: n, dishes: d, seeded: false };
  }
  const restaurants: RawRestaurant[] = JSON.parse(fs.readFileSync(path.join(dataDir, "restaurants.json"), "utf8"));
  const dishes: RawDish[] = JSON.parse(fs.readFileSync(path.join(dataDir, "dishes.json"), "utf8"));
  await db.tx(async (q) => {
    await insertBatched(
      q,
      "restaurants",
      ["id", "name", "city", "cuisine", "description", "lat", "lng", "rating", "open_hours", "is_open", "price_band"],
      restaurants.map((r) => [r.id, r.name, r.city, r.cuisine, r.description, r.lat, r.lng, r.rating, r.open_hours, r.is_open, r.price_band]),
    );
    await insertBatched(
      q,
      "dishes",
      ["id", "restaurant_id", "name", "veg_type", "jain_friendly", "spice_level", "allergens", "price", "prep_minutes", "rating"],
      dishes.map((d) => [d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly, d.spice_level, d.allergens, d.price, d.prep_minutes, d.rating]),
    );
  });
  return { restaurants: restaurants.length, dishes: dishes.length, seeded: true };
}

export interface OpenDbOptions {
  /** "memory" forces an in-memory PGlite (tests, evals). */
  mode?: "auto" | "memory";
}

export async function openDb(opts: OpenDbOptions = {}): Promise<Db> {
  let db: Db;
  if (opts.mode === "memory") db = pgliteDb(null);
  else if (config.databaseUrl) db = postgresDb(config.databaseUrl);
  else db = pgliteDb(config.pgliteDir);
  await db.exec(SCHEMA);
  await seedCatalog(db);
  return db;
}
