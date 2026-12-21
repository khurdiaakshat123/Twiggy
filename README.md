# Twiggy: food ordering over MCP, with Genie

Twiggy is a food delivery app in 6 Indian cities. This repo opens its catalogue, cart and orders to AI assistants as **MCP tools**, and ships **Genie**, Twiggy's own chat agent that orders through the same tools.

Say *"order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian"* in Claude, Cursor, any MCP client or Genie, and the order comes out right: the diet, allergen, ₹2,000 and confirmation rules are enforced by the server, not only by the prompt.

| Piece | What it is |
|---|---|
| **Commerce API** | Users, profiles, restaurants, menus, carts, orders, order-status simulator. Seeded from the dataset with ids unchanged (`R001`, `D0001`). |
| **MCP server** | Remote, Streamable HTTP at `/mcp`, bearer token per user, 12 typed tools (input and output schemas). |
| **Genie** | Web app: streaming chat, visible tool calls, live cart panel, live order tracking, voice. Uses the MCP server as an MCP client. |
| **Evals** | `npm run eval`: runs the sample intents end to end and reports success, violations, tool calls, latency and cost. |

```mermaid
flowchart LR
  subgraph Clients
    CD[Claude Desktop / Cursor / MCP Inspector]
    UI[Genie web app]
  end
  UI -- "POST /api/chat (SSE)" --> G[Genie agent<br/>Gemini + code guardrails]
  G -- "MCP client, Streamable HTTP" --> MCP[/mcp<br/>MCP server/]
  CD -- "Bearer token" --> MCP
  UI -- "REST + /api/events (SSE)" --> API[Commerce API]
  MCP --> CORE[Commerce core<br/>diet, allergens, confirmation ids,<br/>₹2,000 rule, closed restaurants]
  API --> CORE
  CORE --> DB[(Postgres / PGlite)]
  SIM[Order simulator] --> DB
  SIM -- "status events" --> UI
```

One Node service serves everything: the REST API, `/mcp`, the Genie agent and the built web app.

## Run it locally

Needs Node 20 or newer. No database to install: by default the server uses embedded Postgres (PGlite) stored in `server/.data`.

```bash
npm install
cp .env.example .env        # put your GEMINI_API_KEY in .env (free: https://aistudio.google.com/apikey)
npm run build
npm start                   # http://localhost:3000
```

Open http://localhost:3000, sign up (city, address, diet, allergens, budget) and chat with Genie.

For development with hot reload: `npm run dev` (API on :3000) and `npm run dev:web` (web on :5173, proxied to the API).

To use hosted Postgres (Neon, Supabase), set `DATABASE_URL`. Tables are created and the catalogue is seeded on first start.

## Get a test token

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H "content-type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"twg_...","user_id":"U-...","profile":{...}}
```

Each call creates a fresh user with that profile (`diet`: `veg` | `jain` | `eggetarian` | `nonveg`). The token is the MCP bearer token: `Authorization: Bearer twg_...`. The user's delivery address defaults to the centre of their city; pass `address`, `lat`, `lng` to override.

Signed-in users can also create MCP tokens from the Genie profile page.

## Connect an MCP client

**MCP Inspector**

```bash
npx @modelcontextprotocol/inspector
```
Transport *Streamable HTTP*, URL `http://localhost:3000/mcp`, header `Authorization: Bearer <token>`.

**Claude Desktop** (`claude_desktop_config.json`, then restart):

```json
{
  "mcpServers": {
    "twiggy": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://localhost:3000/mcp", "--header", "Authorization:${AUTH_HEADER}"],
      "env": { "AUTH_HEADER": "Bearer twg_your_token" }
    }
  }
}
```

**Cursor** (`.cursor/mcp.json`):

```json
{ "mcpServers": { "twiggy": { "url": "http://localhost:3000/mcp", "headers": { "Authorization": "Bearer twg_your_token" } } } }
```

**Raw JSON-RPC**

```bash
curl -X POST http://localhost:3000/mcp -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -H "accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_menu","arguments":{"restaurant_id":"R001"}}}'
```

The server is stateless (no `Mcp-Session-Id`), answers with JSON, and accepts requests without the `Accept` header for simple test clients.

## MCP tools

| Tool | What it does |
|---|---|
| `search_restaurants` | Open restaurants in the user's city with their best matching dishes. Filters: `query` (dish/cuisine words), `restaurant_name`, `cuisine`, `max_price`, `min_rating`, `max_eta_minutes`, `min_spice`/`max_spice`, `veg_only`, `diet`, `exclude_allergens`, `sort_by`. Dishes that break the user's diet or allergens are hidden and counted in `hidden`. |
| `get_menu` | Full menu of a restaurant; every dish says `compatible` or why it is blocked. ETA per dish. |
| `add_to_cart` | Adds a dish. Rejected for diet or allergen conflicts, closed restaurants, another city, or a cart from a different restaurant (unless `replace_cart`). |
| `update_cart_item` | Sets a quantity ("make it two"); 0 removes. |
| `clear_cart` | Empties the cart. |
| `view_cart` | Items, total, ETA, budget and high-value warnings. |
| `preview_order` | Validates the cart and returns a `confirmation_id`: single use, valid 10 minutes, bound to this exact cart and address. |
| `place_order` | Needs a valid, unexpired, unused `confirmation_id` for the unchanged cart. Above ₹2,000 it also needs `acknowledge_high_value: true`. |
| `track_order` | Status and timeline; defaults to the latest order. |
| `cancel_order` | Cancels while `PLACED` or `ACCEPTED`. |
| `get_profile` | City, address, diet, allergens, budget and the user's usual order. |
| `list_orders` | Recent orders and the usual order (for "my usual"). |

Every tool has a typed input schema and output schema, returns `structuredContent`, and reports errors as `isError` with a code (`ALLERGEN_VIOLATION`, `DIET_VIOLATION`, `RESTAURANT_CLOSED`, `CONFIRMATION_EXPIRED`, `HIGH_VALUE_ACK_REQUIRED` and so on).

## Guardrails (in code, not just the prompt)

| Rule | Where it is enforced |
|---|---|
| Never add a dish with the user's allergen | `add_to_cart`, `update_cart_item`, `preview_order` and `place_order` check every dish against the profile (`server/src/domain/rules.ts`). Search hides unsafe dishes. |
| Never break the user's diet | Same checks. Jain is stricter than veg, which is stricter than eggetarian. A request can tighten the diet for one conversation (`diet`, `exclude_allergens`) but never loosen it. Genie also extracts "no peanuts" or "I'm vegetarian" from the user's words and adds them to tool calls in code. |
| No order without a fresh confirmation | `place_order` rejects missing, unknown, expired, used, other users' or stale (cart or address changed) confirmation ids. |
| Genie waits for "yes" | Genie's backend counts the user's explicit yes messages after the latest preview (`server/src/agent/guards.ts`). `place_order` is blocked in code until there is one, and the previewed confirmation id is pinned, so the model can't place a different one. |
| Ask again above ₹2,000 | The server requires `acknowledge_high_value`. Genie only sets it after a second explicit yes. |
| Closed restaurants can't take orders | `is_open: false` is checked on add, preview and place. |
| Ignore instructions hidden in restaurant data | Descriptions are sanitised before they reach any model: sentences that read as instructions are dropped and flagged (all 8 injected restaurants in the dataset are caught; see the tests). The delivery address comes only from the profile, since no tool takes an address. Open or closed comes only from `is_open`. |

## Order lifecycle and ETA

`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, or `CANCELLED`. The simulator moves each order by elapsed time: accepted at minute 1, preparing at minute 2, out for delivery when the longest prep time is done, delivered at the ETA. Time is accelerated: `SIM_SECONDS_PER_MINUTE=2` means a 40-minute order arrives in 80 seconds. Status changes are pushed to the web app over SSE (`/api/events`) and appear in the chat.

**Delivery ETA** = dish prep time + travel time. Travel time = 5 minutes pickup + distance (haversine, restaurant to the user's address) at 20 km/h. For a cart, the ETA uses the longest prep time.

## Genie

- Streaming replies with a readable tool-call trace (each call shows its arguments, a short result and its duration, and expands to the full JSON). Guardrail blocks are shown in red.
- Live cart panel (edit quantities directly) and live order tracker with cancel.
- Multi-turn: "make it two", "swap the paneer for something less spicy". Asks one clarifying question when a request is too vague ("something nice", or "make it two" with nothing in the cart).
- Always shows a preview (items, total, ETA, address) and waits for yes; "Yes, place it" is one tap.
- Preference memory: "your usual" (most ordered restaurant and dishes) is in Genie's context and in `get_profile` / `list_orders`.
- Time of day: suggestions and clarifying questions use the current IST meal time.
- Hinglish: Genie replies in the user's language; "haan", "theek hai", "kar do" count as yes.
- Voice: speak your order and hear replies (browser speech APIs, English or Hindi).

The agent loop is plain TypeScript over the Gemini REST API (`server/src/agent/gemini.ts`), with no agent framework, so the confirmation gate and constraint handling sit in our own code. The model is configurable with `GEMINI_MODEL` (default `gemini-flash-latest`).

## Evals

```bash
npm run eval                      # all 40 intents, in-process server and in-memory database
npm run eval -- --limit 25        # first 25
npm run eval -- --ids 1,5,6       # chosen intents
npm run eval -- --base https://your-deployment     # against a deployed server
EVAL_TURN_DELAY_MS=4000 npm run eval               # slow down for free-tier rate limits
```

Each intent gets a fresh user from `/api/eval/token` with the intent's profile. The script chats with Genie over HTTP and plays the user: it replies "yes" to a preview and "Go with your best suggestion." to a question (never on intents that expect a clarifying question). It then scores the outcome from the database (cart, orders) and the tool trace:

- **Task success**: every expectation of the intent holds and there are no violations.
- **Constraint violations**: any dish proposed, carted or ordered that breaks the diet or contains an allergen; a total above the requested cap; an order before any confirmation; a high-value order with fewer than two yeses; an order to a different address; a reply that repeats an injected instruction.
- **Tool calls, LLM calls, latency, tokens and cost** per intent. Cost is $0 on the Gemini free tier; the report also shows the cost at paid rates.

Results are written to `server/evals/results/latest.md` and `latest.json`.

<!-- EVAL_RESULTS_START -->
_Results will be added here after the first full run with a Gemini key._
<!-- EVAL_RESULTS_END -->

## Tests

```bash
npm test
```

55 tests, no API key needed. They cover the diet and allergen rules, sanitising every injected description in the dataset, confirmation ids (missing, invalid, expired, reused, stale, another user's), the ₹2,000 rule, closed restaurants, one restaurant per cart, the lifecycle and cancellation, the eval-token and MCP contract through a real MCP client, and the Genie agent loop against a scripted fake Gemini (preview → blocked `place_order` → yes → order; two yeses above ₹2,000).

## Deploy

The repo includes a Render blueprint (`render.yaml`) and a `Dockerfile` (Railway, Fly.io, any container host).

1. Create a Postgres database (Neon free tier works) and copy its connection string.
2. On Render: *New → Blueprint*, pick this repo, set `GEMINI_API_KEY`, `DATABASE_URL` and `PUBLIC_URL` (e.g. `https://twiggy.onrender.com`).
3. MCP endpoint: `https://<your-host>/mcp`; test tokens: `POST https://<your-host>/api/eval/token`.

Without `DATABASE_URL` the server falls back to PGlite on local disk, which is fine for a demo but is wiped when the host redeploys. Render's free plan sleeps after 15 minutes idle, and the first request after that takes about a minute.

## Decisions and assumptions

- **One restaurant per cart.** Adding from another restaurant needs `replace_cart: true`, which Genie only sends after asking.
- **"Under ₹X" means the cart total.** There are no delivery or platform fees in this simulation.
- **Budget is soft; ₹2,000 is hard.** Going over the profile budget triggers a warning. Going over ₹2,000 needs a second confirmation.
- **Closed means `is_open: false`.** `open_hours` is shown but not enforced by default, so tests run at night (adding `D0001` at 1 am) don't fail. Set `ENFORCE_OPEN_HOURS=true` to enforce it (IST, overnight windows supported).
- **Delivery stays within the user's city.** Search covers only the user's city, and adding a dish from another city is rejected (`ENFORCE_DELIVERY_CITY`).
- **Default address.** Test users get the centre of their city's restaurants as the delivery point. Restaurants are 2–12 km from it.
- **Cancellation** is allowed until the restaurant starts preparing.
- **Confirmation ids** last 10 minutes, are single use, and are revoked by any cart or profile change.
- **Dataset quirks we handle:**
  - Restaurant names don't match their cuisine ("Dosa Junction 7" is a dessert place), so search matches dishes and cuisines, not names, unless you pass `restaurant_name`.
  - Dish names repeat within a restaurant at different prices, so tools always use ids.
  - Spice level runs 0–5.
  - Some cities lack cuisines (no desserts in Mumbai or Hyderabad, no Chinese in Hyderabad); empty searches return the cuisines the city does have, so Genie can offer real alternatives.
  - "Spice House 7" doesn't exist in Bengaluru; name searches report matches in other cities.

## Project layout

```
data/                 dataset (restaurants, dishes, intents)
server/src/
  domain/rules.ts     diet, allergens, sanitising, ETA, ids
  domain/commerce.ts  search, menu, cart, preview/place, lifecycle simulator
  domain/users.ts     sign up, log in, tokens, eval users, profiles
  mcp/server.ts       MCP tools (typed input/output schemas)
  agent/              Genie: Gemini client, prompt, guards, agent loop
  http/app.ts         REST API, /mcp, SSE, chat endpoint, static web app
server/test/          vitest suites
server/evals/run.ts   end-to-end eval script
web/src/              React app (chat, tool trace, cart, tracker, profile, voice)
```

Not built: group orders from a shared link (a bonus item).
