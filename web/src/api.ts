export interface User {
  id: string;
  email: string | null;
  name: string;
  city: string;
  address: string;
  lat: number;
  lng: number;
  diet: "veg" | "jain" | "eggetarian" | "nonveg";
  allergens: string[];
  budget: number;
}

export interface CartItem {
  dish_id: string;
  name: string;
  unit_price: number;
  quantity: number;
  line_total: number;
  veg_type: string;
  spice_level: number;
  allergens: string[];
}

export interface Cart {
  restaurant: { id: string; name: string; is_open: boolean } | null;
  items: CartItem[];
  item_count: number;
  total: number;
  eta_minutes: number | null;
  budget: number;
  over_budget: boolean;
  high_value: boolean;
  high_value_threshold: number;
  warnings: string[];
}

export interface Order {
  order_id: string;
  status: "PLACED" | "ACCEPTED" | "PREPARING" | "OUT_FOR_DELIVERY" | "DELIVERED" | "CANCELLED";
  restaurant: { id: string; name: string };
  items: { dish_id: string; name: string; quantity: number; line_total: number }[];
  total: number;
  delivery_address: string;
  eta_minutes: number;
  minutes_remaining: number;
  placed_at: string;
  estimated_delivery_at: string;
  timeline: { status: string; at: string }[];
  can_cancel: boolean;
}

export interface Meta {
  cities: string[];
  diets: string[];
  allergens: string[];
  high_value_threshold: number;
  mcp_url: string;
  genie_enabled: boolean;
}

export interface ToolTrace {
  id: string;
  name: string;
  args: Record<string, unknown>;
  ok?: boolean;
  blocked?: boolean;
  error?: string;
  summary?: string;
  result?: unknown;
  duration_ms?: number;
  pending?: boolean;
}

export interface TurnStats {
  llm_calls: number;
  tool_calls: number;
  input_tokens: number;
  output_tokens: number;
  latency_ms: number;
  models?: string[];
  cost_usd: number;
}

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

const TOKEN_KEY = "twiggy.token";
export const getToken = () => localStorage.getItem(TOKEN_KEY);
export const setToken = (t: string | null) => (t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY));

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const res = await fetch(path, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, body.error ?? "ERROR", body.message ?? `Request failed (${res.status})`);
  return body as T;
}

/** Reads a server-sent event stream from a fetch response (works with POST and auth headers). */
export async function readSse(res: Response, onEvent: (event: string, data: any) => void, signal?: AbortSignal) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  while (!signal?.aborted) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let event = "message";
      const data: string[] = [];
      for (const line of raw.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).trim());
      }
      if (data.length) {
        try {
          onEvent(event, JSON.parse(data.join("\n")));
        } catch {
          /* ignore */
        }
      }
    }
  }
}

export async function streamChat(
  body: { message: string; conversation_id?: string | null },
  onEvent: (event: string, data: any) => void,
  signal?: AbortSignal,
) {
  const token = getToken();
  const res = await fetch("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const b = await res.json().catch(() => ({}));
    throw new ApiError(res.status, b.error ?? "ERROR", b.message ?? "Genie is unavailable.");
  }
  await readSse(res, onEvent, signal);
}

/** Live cart and order updates. Reconnects with backoff until stopped. */
export function subscribeEvents(onEvent: (event: string, data: any) => void): () => void {
  let stopped = false;
  let controller: AbortController | null = null;
  let delay = 1000;
  const loop = async () => {
    while (!stopped) {
      controller = new AbortController();
      try {
        const token = getToken();
        const res = await fetch("/api/events", { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: controller.signal });
        if (res.ok) {
          delay = 1000;
          await readSse(res, onEvent, controller.signal);
        }
      } catch {
        /* reconnect */
      }
      if (stopped) break;
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 15000);
    }
  };
  loop();
  return () => {
    stopped = true;
    controller?.abort();
  };
}

export const rupees = (n: number) => `₹${n.toLocaleString("en-IN")}`;

export const STATUS_LABEL: Record<Order["status"], string> = {
  PLACED: "Order placed",
  ACCEPTED: "Restaurant accepted",
  PREPARING: "Being prepared",
  OUT_FOR_DELIVERY: "Out for delivery",
  DELIVERED: "Delivered",
  CANCELLED: "Cancelled",
};
