import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const here = path.dirname(fileURLToPath(import.meta.url));
// server/src or server/dist -> repo root is two levels up
export const REPO_ROOT = path.resolve(here, "../..");

dotenv.config({ path: path.join(REPO_ROOT, ".env"), quiet: true });

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

const GEMINI_MODELS = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-flash-latest,gemini-3-flash-preview")
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);

export const config = {
  port: num("PORT", 3000),
  publicUrl: process.env.PUBLIC_URL || `http://localhost:${num("PORT", 3000)}`,
  databaseUrl: process.env.DATABASE_URL || "",
  pgliteDir: process.env.PGLITE_DIR || path.join(REPO_ROOT, "server", ".data", "pglite"),
  dataDir: process.env.DATA_DIR || path.join(REPO_ROOT, "data"),
  webDist: path.join(REPO_ROOT, "web", "dist"),

  geminiApiKey: process.env.GEMINI_API_KEY || "",
  // Comma-separated fallback list: the next model is used when one is overloaded, out of quota or retired.
  geminiModels: GEMINI_MODELS,
  geminiModel: GEMINI_MODELS[0],
  // USD per 1M tokens, used for the cost estimate in evals (free tier is $0 actual).
  priceInputPerM: num("GEMINI_INPUT_PRICE_PER_M", 0.3),
  priceOutputPerM: num("GEMINI_OUTPUT_PRICE_PER_M", 2.5),
  agentMaxSteps: num("AGENT_MAX_STEPS", 10),

  // Commerce rules
  highValueThreshold: num("HIGH_VALUE_THRESHOLD", 2000),
  confirmationTtlSeconds: num("CONFIRMATION_TTL_SECONDS", 600),
  maxQuantityPerItem: num("MAX_QUANTITY_PER_ITEM", 50),
  riderSpeedKmph: num("RIDER_SPEED_KMPH", 20),
  pickupBufferMinutes: num("PICKUP_BUFFER_MINUTES", 5),
  enforceOpenHours: bool("ENFORCE_OPEN_HOURS", false),
  enforceDeliveryCity: bool("ENFORCE_DELIVERY_CITY", true),
  evalTokenEnabled: bool("EVAL_TOKEN_ENABLED", true),

  // Order simulator
  simSecondsPerMinute: num("SIM_SECONDS_PER_MINUTE", 2),
  simTickMs: num("SIM_TICK_MS", 1000),
};

export type Config = typeof config;
