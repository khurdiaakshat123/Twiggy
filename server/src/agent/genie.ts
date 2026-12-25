import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { config } from "../config.js";
import type { Db } from "../db.js";
import { getCatalog, usualOrder, viewCart } from "../domain/commerce.js";
import { randomId, type User } from "../domain/rules.js";
import { createToken } from "../domain/users.js";
import { type FunctionDeclaration, type GeminiContent, type GeminiPart, streamGemini, toFunctionDeclaration } from "./gemini.js";
import {
  type PendingConfirmation, type SessionConstraints, applyPriceCap, applyTurnConstraints, buildFoodVocabulary, isAffirmative,
  isVagueRequest, mergeSession, overLimitError, placeOrderGate,
} from "./guards.js";
import { buildSystemPrompt } from "./prompt.js";

export interface ToolTrace {
  id: string;
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  blocked?: boolean;
  error?: string;
  summary: string;
  duration_ms: number;
}

export interface DisplayMessage {
  role: "user" | "assistant";
  text: string;
  tools?: ToolTrace[];
  at: string;
}

export interface TurnStats {
  llm_calls: number;
  tool_calls: number;
  input_tokens: number;
  output_tokens: number;
  latency_ms: number;
  cost_usd: number;
  /** Models that answered in this turn (more than one if a fallback kicked in). */
  models: string[];
}

export interface GenieState {
  history: GeminiContent[];
  display: DisplayMessage[];
  pending: PendingConfirmation | null;
  session: SessionConstraints;
  turn: number;
  totals: Omit<TurnStats, "latency_ms" | "models">;
}

export type GenieEvent =
  | { type: "start"; conversation_id: string; turn: number }
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; id: string; name: string; ok: boolean; blocked?: boolean; error?: string; summary: string; result: unknown; duration_ms: number }
  | { type: "cart"; cart: unknown }
  | { type: "awaiting_confirmation"; confirmation_id: string; total: number; high_value: boolean }
  | { type: "order"; order: unknown }
  | { type: "done"; text: string; stats: TurnStats }
  | { type: "error"; message: string };

const CART_TOOLS = new Set(["add_to_cart", "update_cart_item", "clear_cart"]);

const vocabularies = new WeakMap<object, Set<string>>();
async function foodVocabulary(db: Db): Promise<Set<string>> {
  const catalog = await getCatalog(db);
  let vocab = vocabularies.get(catalog);
  if (!vocab) {
    vocab = buildFoodVocabulary(
      [...catalog.dishes.values()].map((d) => d.name),
      [...catalog.restaurants.values()].map((r) => r.cuisine),
    );
    vocabularies.set(catalog, vocab);
  }
  return vocab;
}

const VAGUE_HINT = `

## This turn
The user's first message names no dish, cuisine, meal, price or diet, so it is too vague to act on. Do not search or add anything yet. Ask exactly one short clarifying question that offers 2 or 3 concrete options suited to the time of day (for example a cuisine, a dish type and a price range).`;
const TIGHTEN_TOOLS = new Set(["search_restaurants", "get_menu", "add_to_cart", "update_cart_item", "preview_order"]);

function freshState(): GenieState {
  return {
    history: [],
    display: [],
    pending: null,
    session: { allergens: [] },
    turn: 0,
    totals: { llm_calls: 0, tool_calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0 },
  };
}

export async function loadConversation(db: Db, userId: string, id?: string): Promise<{ id: string; state: GenieState }> {
  if (id) {
    const [row] = await db.query<{ state: any }>("SELECT state FROM conversations WHERE id = $1 AND user_id = $2", [id, userId]);
    if (row) {
      const state = typeof row.state === "string" ? JSON.parse(row.state) : row.state;
      return { id, state: { ...freshState(), ...state } };
    }
  }
  const newId = randomId("CHAT", 10);
  await db.query("INSERT INTO conversations (id, user_id, state) VALUES ($1, $2, $3)", [newId, userId, JSON.stringify(freshState())]);
  return { id: newId, state: freshState() };
}

async function saveConversation(db: Db, id: string, state: GenieState) {
  // Keep the model context bounded; cut only at a plain user message so call/response pairs stay intact.
  if (state.history.length > 60) {
    let start = state.history.length - 50;
    while (start < state.history.length && !(state.history[start].role === "user" && state.history[start].parts.some((p) => typeof p.text === "string"))) start++;
    state.history = state.history.slice(start);
  }
  if (state.display.length > 200) state.display = state.display.slice(-200);
  await db.query("UPDATE conversations SET state = $2, updated_at = now() WHERE id = $1", [id, JSON.stringify(state)]);
}

// Genie talks to Twiggy through the same MCP endpoint as external assistants.
const genieTokens = new Map<string, string>();
async function genieToken(db: Db, userId: string): Promise<string> {
  let t = genieTokens.get(userId);
  if (!t) {
    await db.query("DELETE FROM tokens WHERE user_id = $1 AND kind = 'genie'", [userId]);
    t = await createToken(db, userId, "genie", "Genie web agent");
    genieTokens.set(userId, t);
  }
  return t;
}

let toolCache: FunctionDeclaration[] | null = null;

function parseToolResult(res: any): { ok: boolean; data: Record<string, unknown> } {
  if (!res.isError && res.structuredContent) return { ok: true, data: res.structuredContent };
  const text = (res.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
  try {
    const parsed = JSON.parse(text);
    return { ok: !res.isError, data: typeof parsed === "object" && parsed ? parsed : { result: parsed } };
  } catch {
    return { ok: !res.isError, data: res.isError ? { error: "TOOL_ERROR", message: text } : { result: text } };
  }
}

function summarize(name: string, ok: boolean, data: any): string {
  if (!ok) return `${data.error ?? "error"}: ${String(data.message ?? "").slice(0, 160)}`;
  switch (name) {
    case "search_restaurants":
      return `${data.result_count} restaurant(s) in ${data.city}` + (data.hidden?.incompatible_dishes ? `, ${data.hidden.incompatible_dishes} unsafe dish(es) hidden` : "");
    case "get_menu":
      return `${data.restaurant?.name}: ${data.compatible_count}/${data.dish_count} dishes fit your profile`;
    case "add_to_cart":
    case "update_cart_item":
    case "clear_cart":
    case "view_cart": {
      const cart = data.cart ?? data;
      return `cart: ${cart.item_count} item(s), ₹${cart.total}`;
    }
    case "preview_order":
      return `preview ₹${data.total}, ETA ${data.eta_minutes} min, id ${data.confirmation_id}`;
    case "place_order":
      return `order ${data.order_id} placed, ETA ${data.eta_minutes} min`;
    case "track_order":
    case "cancel_order":
      return `order ${data.order_id}: ${data.status}`;
    case "get_profile":
      return `profile: ${data.diet}, ${data.city}`;
    case "list_orders":
      return `${data.orders?.length ?? 0} past order(s)`;
    default:
      return "ok";
  }
}

function describeCart(cart: Awaited<ReturnType<typeof viewCart>>): string {
  if (!cart.items.length) return "empty";
  return `${cart.restaurant?.name} (${cart.restaurant?.id}): ${cart.items.map((i) => `${i.quantity} x ${i.name} (${i.dish_id})`).join(", ")}; total ₹${cart.total}`;
}

export interface RunTurnOptions {
  db: Db;
  user: User;
  conversationId?: string;
  message: string;
  mcpUrl: string;
  emit: (e: GenieEvent) => void;
  signal?: AbortSignal;
}

export interface TurnResult {
  conversationId: string;
  text: string;
  stats: TurnStats;
  tools: ToolTrace[];
}

export async function runGenieTurn(opts: RunTurnOptions): Promise<TurnResult> {
  const started = Date.now();
  const { db, user, emit } = opts;
  if (!config.geminiApiKey) throw new Error("GEMINI_API_KEY is not set. Add it to .env to use Genie.");

  const conv = await loadConversation(db, user.id, opts.conversationId);
  const state = conv.state;
  state.turn += 1;
  emit({ type: "start", conversation_id: conv.id, turn: state.turn });

  // Code-level confirmation tracking: count consecutive explicit yeses since the last preview.
  if (state.pending) state.pending.approvals = isAffirmative(opts.message) ? state.pending.approvals + 1 : 0;
  const merged = mergeSession(state.session, opts.message);
  state.session = merged.session;
  const turnConstraints = merged.turn;

  state.history.push({ role: "user", parts: [{ text: opts.message }] });
  state.display.push({ role: "user", text: opts.message, at: new Date().toISOString() });

  const token = await genieToken(db, user.id);
  const client = new Client({ name: "twiggy-genie", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(opts.mcpUrl), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);

  const stats: TurnStats = { llm_calls: 0, tool_calls: 0, input_tokens: 0, output_tokens: 0, latency_ms: 0, cost_usd: 0, models: [] };
  const traces: ToolTrace[] = [];
  let finalText = "";

  try {
    if (!toolCache) {
      const { tools } = await client.listTools();
      toolCache = tools.map(toFunctionDeclaration);
    }
    const ctx = { db, user };
    const usual = await usualOrder(ctx);
    // A vague first request gets one clarifying question: that step runs without tools.
    const vague =
      state.turn === 1 && !state.pending && (await viewCart(ctx)).items.length === 0 && isVagueRequest(opts.message, await foodVocabulary(db));

    for (let step = 0; step < config.agentMaxSteps; step++) {
      const cart = await viewCart(ctx);
      const system = buildSystemPrompt({
        user,
        usual,
        turn: turnConstraints,
        cartSummary: describeCart(cart),
        pendingSummary: state.pending
          ? `${state.pending.confirmation_id}, total ₹${state.pending.total}${state.pending.high_value ? " (high value: needs two yeses)" : ""}; yeses so far: ${state.pending.approvals}`
          : null,
      });
      let stepText = "";
      const r = await streamGemini({
        apiKey: config.geminiApiKey,
        model: config.geminiModels,
        system: vague && step === 0 ? system + VAGUE_HINT : system,
        contents: state.history,
        tools: vague && step === 0 ? undefined : toolCache,
        signal: opts.signal,
        onText: (delta) => {
          if (!stepText && finalText) emit({ type: "text", delta: "\n\n" });
          stepText += delta;
          emit({ type: "text", delta });
        },
      });
      stats.llm_calls++;
      if (!stats.models.includes(r.model)) stats.models.push(r.model);
      stats.input_tokens += r.usage.input;
      stats.output_tokens += r.usage.output + r.usage.thoughts;
      if (stepText) finalText += (finalText ? "\n\n" : "") + stepText;
      if (r.parts.length) state.history.push({ role: "model", parts: r.parts });
      if (!r.functionCalls.length) break;

      const responses: GeminiPart[] = [];
      for (const call of r.functionCalls) {
        stats.tool_calls++;
        const id = randomId("T", 6);
        let args: Record<string, unknown> = { ...(call.args ?? {}) };
        if (TIGHTEN_TOOLS.has(call.name)) args = applyTurnConstraints(args, turnConstraints);
        if (call.name === "search_restaurants") args = applyPriceCap(args, turnConstraints.maxTotal);
        emit({ type: "tool_call", id, name: call.name, args });
        const t0 = Date.now();
        let ok = false;
        let blocked = false;
        let data: Record<string, unknown>;

        const gate = call.name === "place_order" ? placeOrderGate(state.pending, args) : null;
        // The user's stated price limit is a hard limit for previews and orders.
        const limit = turnConstraints.maxTotal;
        let overLimit: ReturnType<typeof overLimitError> | null = null;
        if (limit && call.name === "preview_order") {
          const total = (await viewCart(ctx)).total;
          if (total > limit) overLimit = overLimitError(total, limit);
        } else if (limit && call.name === "place_order" && state.pending && state.pending.total > limit) {
          overLimit = overLimitError(state.pending.total, limit);
        }
        if (overLimit) {
          blocked = true;
          data = overLimit;
        } else if (gate && !gate.allowed) {
          blocked = true;
          data = gate.error;
        } else {
          if (gate?.allowed) args = gate.args;
          try {
            const res = await client.callTool({ name: call.name, arguments: args });
            ({ ok, data } = parseToolResult(res));
          } catch (e) {
            data = { error: "TOOL_CALL_FAILED", message: e instanceof Error ? e.message : String(e) };
          }
        }
        const duration = Date.now() - t0;
        const summary = blocked ? `blocked: ${(data as any).error}` : summarize(call.name, ok, data);
        const trace: ToolTrace = { id, name: call.name, args, ok, blocked, summary, duration_ms: duration, ...(ok ? {} : { error: String((data as any).error ?? "error") }) };
        traces.push(trace);
        emit({ type: "tool_result", id, name: call.name, ok, blocked, error: trace.error, summary, result: data, duration_ms: duration });

        // Keep the confirmation state in step with what the server did.
        if (ok && call.name === "preview_order") {
          const d = data as any;
          state.pending = { confirmation_id: d.confirmation_id, total: d.total, high_value: !!d.requires_high_value_ack, approvals: 0 };
          emit({ type: "awaiting_confirmation", confirmation_id: d.confirmation_id, total: d.total, high_value: !!d.requires_high_value_ack });
        }
        if (ok && CART_TOOLS.has(call.name)) {
          state.pending = null;
          emit({ type: "cart", cart: (data as any).cart });
        }
        if (ok && call.name === "place_order") {
          state.pending = null;
          state.session.maxTotal = undefined; // a limit applies to one order
          emit({ type: "order", order: data });
          emit({ type: "cart", cart: await viewCart(ctx) });
        }
        if (ok && call.name === "cancel_order") emit({ type: "order", order: data });

        responses.push({ functionResponse: { name: call.name, response: data, ...(call.id ? { id: call.id } : {}) } });
      }
      state.history.push({ role: "user", parts: responses });
      if (step === config.agentMaxSteps - 1 && !finalText) {
        finalText = "Sorry, that took too many steps. Could you rephrase or narrow it down?";
        emit({ type: "text", delta: finalText });
      }
    }
  } finally {
    await client.close().catch(() => undefined);
  }

  if (!finalText.trim()) {
    finalText = "Sorry, I couldn't come up with a reply. Could you try again?";
    emit({ type: "text", delta: finalText });
  }
  stats.latency_ms = Date.now() - started;
  stats.cost_usd = (stats.input_tokens * config.priceInputPerM + stats.output_tokens * config.priceOutputPerM) / 1e6;
  state.totals.llm_calls += stats.llm_calls;
  state.totals.tool_calls += stats.tool_calls;
  state.totals.input_tokens += stats.input_tokens;
  state.totals.output_tokens += stats.output_tokens;
  state.totals.cost_usd += stats.cost_usd;
  state.display.push({ role: "assistant", text: finalText, tools: traces, at: new Date().toISOString() });
  await saveConversation(db, conv.id, state);
  emit({ type: "done", text: finalText, stats });
  return { conversationId: conv.id, text: finalText, stats, tools: traces };
}
