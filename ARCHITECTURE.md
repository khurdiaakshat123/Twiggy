# Twiggy architecture

This document explains how Twiggy is put together and why. For setup, the tool list and the eval results, see the [README](README.md).

## The main idea

Twiggy lets an AI assistant order food for a user. A language model can misread a request or be tricked, so the model is never trusted with the rules. It chooses which tool to call. Ordinary code decides whether that call is allowed.

Two decisions follow from this:

1. **One commerce core.** The REST API and the MCP tools call the same functions, so diet, allergen and confirmation rules can't differ between them.
2. **Genie has no private way to act.** Twiggy's own chat agent orders through the same `/mcp` endpoint that Claude Desktop or Cursor would use.

## System overview

One Node service runs everything: the website, the REST API, the MCP server, the Genie agent and the order simulator.

```mermaid
flowchart TB
  EXT["External MCP client<br/>Claude Desktop, Cursor, Inspector"]
  WEB["Genie web app<br/>React"]

  subgraph NODE["Node service (Express)"]
    CHAT["POST /api/chat<br/>Genie agent and its guards"]
    MCP["POST /mcp<br/>MCP server, 12 tools"]
    REST["REST API<br/>/api/..."]
    SSE["GET /api/events<br/>live updates"]
    CORE["Commerce core<br/>rules, cart, orders"]
    SIM["Order simulator"]
    BUS["In-process event bus"]
  end

  DB[("Postgres")]
  LLM["Gemini API"]

  WEB --> CHAT
  WEB --> REST
  SSE --> WEB
  EXT --> MCP
  CHAT --> LLM
  CHAT -->|"MCP client"| MCP
  MCP --> CORE
  REST --> CORE
  CORE --> DB
  SIM --> DB
  CORE --> BUS
  SIM --> BUS
  BUS --> SSE
```

| Part | Files | Job |
|---|---|---|
| HTTP layer | `server/src/http/app.ts` | Routes, bearer-token check, streaming, serves the built website |
| Commerce core | `server/src/domain/` | Search, menu, cart, preview, orders, users and every business rule |
| MCP server | `server/src/mcp/server.ts` | Describes 12 tools with typed input and output, and calls the core |
| Genie | `server/src/agent/` | Agent loop, prompt, code guards and Gemini client |
| Database | `server/src/db.ts` | Schema, seeding, and one interface over Postgres and PGlite |
| Live updates | `server/src/events.ts` | Sends cart and order changes to the right user |
| Web app | `web/src/` | Chat, tool trace, cart, order tracker, profile and voice |

**Stack:** TypeScript, Node, Express 5, the official MCP TypeScript SDK, zod, Postgres, React 19 and Vite. Genie calls the Gemini REST API directly, without an agent framework, so the confirmation gate sits in our own loop and is easy to test.

## How an order happens

```mermaid
sequenceDiagram
  actor U as User
  participant G as Genie agent
  participant L as Gemini
  participant M as MCP server
  participant C as Commerce core

  U->>G: "spicy dinner under 300, no peanuts"
  Note over G: Code extracts the limit (300)<br/>and the allergen (peanut)
  G->>L: Message, profile, tools
  L-->>G: Call search_restaurants
  G->>M: search_restaurants + extracted limits
  M->>C: Search with profile and limits
  C-->>G: Safe dishes only
  L-->>G: Call add_to_cart, then preview_order
  G->>M: add_to_cart, preview_order
  M->>C: Check rules, create confirmation id
  C-->>G: Preview and confirmation id
  G-->>U: Items, total, ETA, address. "Reply yes"
  U->>G: "yes"
  Note over G: Code recognises the yes
  L-->>G: Call place_order
  Note over G: Gate checks the yes and<br/>pins the previewed id
  G->>M: place_order(confirmation id)
  M->>C: Recheck everything, create order
  C-->>U: Order placed, live tracking starts
```

If the model calls `place_order` before the user says yes, the call never leaves Genie. The model gets an error telling it to ask the user first.

## Where each rule is enforced

There are two layers. The **core** protects every client. **Genie's guards** add checks that need the user's own words, which the MCP server never sees.

| Rule | Commerce core (every client) | Genie's guards (web chat only) |
|---|---|---|
| Diet and allergens | Every dish is checked on add, on quantity change, at preview and at order. Unsafe dishes are hidden from search. | "No peanuts" or "I'm vegetarian" in chat is extracted and added to tool calls |
| Confirmation | `place_order` needs an id that is known, unexpired, unused, owned by this user, and issued for this exact cart and address | Needs a clear yes after the latest preview, and always uses the previewed id |
| Orders above ₹2,000 | Needs `acknowledge_high_value: true` | Sends that flag only after a second yes |
| Stated price limit ("under ₹300") | `max_price` filters search | Blocks a preview or order above the limit |
| Closed restaurant, other city | Rejected on add, at preview and at order | |
| Instructions hidden in restaurant text | Suspicious sentences are removed before any model sees them | The prompt also says restaurant text is data |
| Vague first message | | That step runs without tools, so Genie has to ask a question |

A request can make a profile stricter but never looser. Diets are ranked jain, veg, eggetarian, nonveg, and the stricter one always wins (`stricterDiet` in `rules.ts`).

### Confirmation ids

`preview_order` creates a confirmation id that lasts 10 minutes and works once. It stores a hash of the cart items, quantities and delivery address. Changing the cart or profile cancels any open id.

`place_order` runs in one database transaction:

1. Lock the confirmation row, so two requests with the same id can't both pass.
2. Check that it exists, belongs to this user, and is unused, not cancelled and not expired.
3. Compare the cart hash with the one from the preview.
4. Recheck diet, allergens, city and closed status, then the ₹2,000 rule.
5. Create the order, mark the id as used and empty the cart.

`orders.confirmation_id` is also unique in the database, as a second guard against double orders.

### Hostile restaurant text

Some descriptions in the dataset contain instructions aimed at AI assistants. `sanitizeRestaurantText` drops sentences that match known patterns and flags the restaurant. Patterns can miss new wording, so the design doesn't depend on them: no tool accepts a delivery address, open or closed status comes only from `is_open`, and an order still needs a confirmation id.

## Genie's agent loop

Each message runs `runGenieTurn` in `genie.ts`:

1. Load the conversation from the database.
2. Read the user's words in code: is this a yes, and does it state a diet, allergen or price limit?
3. Build the system prompt from the profile, current cart, pending preview, usual order and time of day.
4. Call Gemini and stream its text to the browser.
5. For each tool call, tighten the arguments, run the guards, then call the MCP server.
6. Give the results back to Gemini and repeat, up to 10 steps.
7. Save the conversation and send the turn's statistics.

Tool definitions come from the MCP server's own tool list, converted to Gemini's schema format, so they are written only once. To build the prompt and check totals, Genie reads the cart and order history directly from the core. Its actions always go through MCP.

**Model fallback.** `GEMINI_MODEL` is an ordered list. If a model is overloaded, out of quota, retired or silent for 30 seconds, the next one is tried. The one that works is preferred for 10 minutes. The chat stream sends a ping every 15 seconds so slow replies don't drop the connection.

## MCP server

- **Transport:** Streamable HTTP at `POST /mcp`, stateless. Each request builds a server object tied to the user who owns the token, so there is no session to mix up.
- **Auth:** one bearer token per user. Tokens are random, and only their SHA-256 hash is stored.
- **Results:** tools return `structuredContent` with an output schema. Rule failures return `isError` with a code such as `ALLERGEN_VIOLATION`, so an assistant can explain them.

## Data model

| Table | Holds |
|---|---|
| `restaurants`, `dishes` | The dataset, with its original ids (`R001`, `D0001`) |
| `users` | Login, city, address, diet, allergens, budget |
| `tokens` | Hashed tokens: website session, MCP, eval, Genie |
| `cart_items` | One row per user and dish |
| `confirmations` | Preview ids with cart hash, total, expiry, used and cancelled times |
| `orders`, `order_events` | Orders, a copy of their items and prices, and the status timeline |
| `conversations` | Genie's chat state, including the pending preview and stated limits |

Tables are created and the dataset is loaded on first start. The catalogue doesn't change while the app runs, so it is kept in memory after loading.

With `DATABASE_URL` set, the server uses Postgres. Without it, it uses PGlite, an embedded Postgres, so local runs and tests need no database. Both run the same SQL.

## Order tracking

An order moves `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, or to `CANCELLED` while it is still `PLACED` or `ACCEPTED`.

The status is worked out from the time since the order was placed, not from a timer per order. If the server sleeps or restarts, orders catch up to the correct status when it wakes. A loop checks active orders every second and publishes changes to the event bus, which pushes them to the browser over `/api/events`.

## Deployment

`render.yaml` defines one Render web service in Singapore, with Neon Postgres in the same region to keep database calls short. The website, API and MCP endpoint share one address. Secrets (`GEMINI_API_KEY`, `DATABASE_URL`) are set in Render and never committed.

Hosted Postgres can close idle connections. The connection pool logs this and reconnects, so it doesn't stop the server.

## Testing

- **Automated tests** (`server/test/`) cover the rules, confirmation ids, order lifecycle, the MCP contract through a real MCP client, model fallback, and Genie's loop against a scripted fake Gemini. They need no API key.
- **Evals** (`server/evals/run.ts`) run the 40 sample requests through real Gemini, Genie, MCP and the database, then score the resulting cart and orders. Results and scoring notes are in the [README](README.md#evals).

## Trade-offs and known limits

- **One server instance.** The event bus and Genie's own tokens live in memory. Running several copies would need a shared channel such as Postgres `LISTEN/NOTIFY` or Redis, and shared token storage.
- **External assistants and "yes".** The MCP server can require a preview and a valid confirmation id, but it can't see whether a person in another app really said yes. Only Genie can check that. The same is true of limits stated in chat.
- **Phrase matching.** Yes, diet, allergen and price detection use English and Hinglish patterns. An unrecognised yes is treated as not a yes, so Genie asks again. An unrecognised limit depends on the model passing it to the tools.
- **Delivery time.** "In 30 minutes" filters search results but isn't checked again when the order is placed.
- **Simultaneous cart edits.** Two adds for the same user at the same moment aren't locked against each other, so the one-restaurant rule could be bypassed. Ordering is locked.
- **Test tokens are open.** `POST /api/eval/token` needs no login, because automated tests use it, and there is no rate limiting. Set `EVAL_TOKEN_ENABLED=false` to turn it off.
- **Tokens don't expire.** Logging out deletes the website token. MCP tokens stay valid.
- **Constant polling.** The one-second order check means the database never goes idle while the server is awake.
- **Opening hours** are shown but not enforced by default (`ENFORCE_OPEN_HOURS`), so the app can be tested at any time of day.
- **Not built:** group orders from a shared link.
