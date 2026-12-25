import fs from "node:fs";
import path from "node:path";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { config } from "../config.js";
import type { Db } from "../db.js";
import * as commerce from "../domain/commerce.js";
import { CITIES, CITY_CENTRES, CommerceError, KNOWN_ALLERGENS, type User } from "../domain/rules.js";
import * as users from "../domain/users.js";
import { bus } from "../events.js";
import { createMcpServer } from "../mcp/server.js";
import { type GenieEvent, loadConversation, runGenieTurn } from "../agent/genie.js";

type AuthedLocals = { user: User; token: string; tokenKind: users.TokenKind };

function bearer(req: Request): string | null {
  const h = req.headers.authorization;
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1].trim() : null;
}

const asyncRoute =
  (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);

function sendError(res: Response, e: unknown) {
  if (e instanceof CommerceError) {
    res.status(e.status).json({ error: e.code, message: e.message, ...e.details });
    return;
  }
  console.error("[http]", e);
  res.status(500).json({ error: "INTERNAL_ERROR", message: e instanceof Error ? e.message : "Internal error" });
}

function sseHeaders(res: Response) {
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
}

function sseSend(res: Response, event: string, data: unknown) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function createApp(db: Db) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", true);
  app.use(cors({ origin: true, exposedHeaders: ["Mcp-Session-Id", "WWW-Authenticate"] }));
  app.use(express.json({ limit: "1mb" }));

  const auth = (req: Request, res: Response, next: NextFunction) => {
    const token = bearer(req);
    users.authenticate(db, token).then((found) => {
      if (!found) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="twiggy", error="invalid_token"');
        res.status(401).json({ error: "UNAUTHORIZED", message: "Send a valid token as 'Authorization: Bearer <token>'." });
        return;
      }
      (res.locals as AuthedLocals).user = found.user;
      (res.locals as AuthedLocals).token = token!;
      (res.locals as AuthedLocals).tokenKind = found.kind;
      next();
    }, next);
  };
  const ctxOf = (res: Response): commerce.Ctx => ({ db, user: (res.locals as AuthedLocals).user });

  // -------------------------------------------------------------------------
  // Meta
  // -------------------------------------------------------------------------
  app.get("/api/health", (_req, res) => res.json({ ok: true, db: db.kind, model: config.geminiModel, models: config.geminiModels, genie: !!config.geminiApiKey }));
  app.get("/api/meta", (_req, res) =>
    res.json({
      cities: CITIES,
      city_centres: CITY_CENTRES,
      diets: ["veg", "jain", "eggetarian", "nonveg"],
      allergens: KNOWN_ALLERGENS,
      high_value_threshold: config.highValueThreshold,
      mcp_url: `${config.publicUrl.replace(/\/$/, "")}/mcp`,
      genie_enabled: !!config.geminiApiKey,
    }),
  );

  // -------------------------------------------------------------------------
  // Auth and profile (M1)
  // -------------------------------------------------------------------------
  app.post("/api/auth/signup", asyncRoute(async (req, res) => {
    const out = await users.signup(db, req.body ?? {});
    res.status(201).json({ token: out.token, user: users.publicUser(out.user) });
  }));
  app.post("/api/auth/login", asyncRoute(async (req, res) => {
    const out = await users.login(db, req.body ?? {});
    res.json({ token: out.token, user: users.publicUser(out.user) });
  }));
  app.post("/api/auth/logout", auth, asyncRoute(async (_req, res) => {
    await users.revokeToken(db, (res.locals as AuthedLocals).token);
    res.json({ ok: true });
  }));
  app.get("/api/me", auth, (_req, res) => res.json({ user: users.publicUser((res.locals as AuthedLocals).user) }));
  app.put("/api/me", auth, asyncRoute(async (req, res) => {
    const user = await users.updateProfile(db, (res.locals as AuthedLocals).user, req.body ?? {});
    res.json({ user: users.publicUser(user) });
  }));
  app.post("/api/me/mcp-token", auth, asyncRoute(async (req, res) => {
    const label = typeof req.body?.label === "string" ? req.body.label.slice(0, 60) : "MCP client";
    const token = await users.createToken(db, (res.locals as AuthedLocals).user.id, "mcp", label);
    res.status(201).json({ token, mcp_url: `${config.publicUrl.replace(/\/$/, "")}/mcp` });
  }));

  // Test token for automated tests: fresh user with the given profile.
  app.post("/api/eval/token", asyncRoute(async (req, res) => {
    if (!config.evalTokenEnabled) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }
    const out = await users.createEvalUser(db, req.body ?? {});
    res.json({ token: out.token, user_id: out.user.id, profile: users.publicUser(out.user) });
  }));

  // -------------------------------------------------------------------------
  // Commerce REST API (M2): same functions the MCP tools call
  // -------------------------------------------------------------------------
  const num = (v: unknown) => (v === undefined || v === "" ? undefined : Number(v));
  const list = (v: unknown) => (typeof v === "string" && v ? v.split(",") : Array.isArray(v) ? (v as string[]) : undefined);

  app.get("/api/restaurants", auth, asyncRoute(async (req, res) => {
    const q = req.query as Record<string, string>;
    res.json(
      await commerce.searchRestaurants(ctxOf(res), {
        query: q.query ?? q.q,
        restaurant_name: q.restaurant_name,
        cuisine: q.cuisine,
        veg_only: q.veg_only === "true",
        diet: q.diet,
        exclude_allergens: list(q.exclude_allergens),
        max_price: num(q.max_price),
        min_rating: num(q.min_rating),
        max_eta_minutes: num(q.max_eta_minutes),
        min_spice: num(q.min_spice),
        max_spice: num(q.max_spice),
        include_closed: q.include_closed === "true",
        sort_by: q.sort_by as any,
        limit: num(q.limit),
      }),
    );
  }));
  app.get("/api/restaurants/:id/menu", auth, asyncRoute(async (req, res) => {
    res.json(await commerce.getMenu(ctxOf(res), { restaurant_id: String(req.params.id), only_compatible: req.query.only_compatible === "true" }));
  }));
  app.get("/api/cart", auth, asyncRoute(async (_req, res) => res.json(await commerce.viewCart(ctxOf(res)))));
  app.post("/api/cart/items", auth, asyncRoute(async (req, res) => res.json(await commerce.addToCart(ctxOf(res), req.body ?? {}))));
  app.patch("/api/cart/items/:dishId", auth, asyncRoute(async (req, res) =>
    res.json(await commerce.updateCartItem(ctxOf(res), { dish_id: String(req.params.dishId), quantity: Number(req.body?.quantity) })),
  ));
  app.delete("/api/cart", auth, asyncRoute(async (_req, res) => res.json(await commerce.clearCart(ctxOf(res)))));
  app.post("/api/orders/preview", auth, asyncRoute(async (_req, res) => res.json(await commerce.previewOrder(ctxOf(res)))));
  app.post("/api/orders", auth, asyncRoute(async (req, res) => res.status(201).json(await commerce.placeOrder(ctxOf(res), req.body ?? {}))));
  app.get("/api/orders", auth, asyncRoute(async (req, res) => res.json(await commerce.listOrders(ctxOf(res), { limit: num(req.query.limit) }))));
  app.get("/api/orders/:id", auth, asyncRoute(async (req, res) => res.json(await commerce.trackOrder(ctxOf(res), { order_id: String(req.params.id) }))));
  app.post("/api/orders/:id/cancel", auth, asyncRoute(async (req, res) =>
    res.json(await commerce.cancelOrder(ctxOf(res), { order_id: String(req.params.id), reason: req.body?.reason })),
  ));

  // Live cart and order updates for the signed-in user (G3). Uses fetch streaming so the token stays in a header.
  app.get("/api/events", auth, (req, res) => {
    const user = (res.locals as AuthedLocals).user;
    sseHeaders(res);
    sseSend(res, "hello", { user_id: user.id });
    const unsubscribe = bus.subscribe(user.id, (e) => sseSend(res, e.type, e));
    const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
    req.on("close", () => {
      clearInterval(ping);
      unsubscribe();
    });
  });

  // -------------------------------------------------------------------------
  // Genie chat (M4): streams agent events as SSE
  // -------------------------------------------------------------------------
  app.post("/api/chat", auth, asyncRoute(async (req, res) => {
    const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
    if (!message) throw new CommerceError("EMPTY_MESSAGE", "Say something to Genie.");
    if (message.length > 2000) throw new CommerceError("MESSAGE_TOO_LONG", "Keep messages under 2000 characters.");
    if (!config.geminiApiKey) throw new CommerceError("GENIE_DISABLED", "Genie needs GEMINI_API_KEY on the server.", {}, 503);
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) abort.abort();
    });
    sseHeaders(res);
    const emit = (e: GenieEvent) => {
      if (!res.writableEnded) sseSend(res, e.type, e);
    };
    // Keep-alive while Gemini is slow or rate-limited (a retry can wait over a minute), so
    // browsers, proxies and HTTP clients don't drop the stream as idle.
    const ping = setInterval(() => {
      if (!res.writableEnded) res.write(": ping\n\n");
    }, 15_000);
    try {
      await runGenieTurn({
        db,
        user: (res.locals as AuthedLocals).user,
        conversationId: typeof req.body?.conversation_id === "string" ? req.body.conversation_id : undefined,
        message,
        mcpUrl: `http://127.0.0.1:${(req.socket.localPort ?? config.port)}/mcp`,
        emit,
        signal: abort.signal,
      });
    } catch (e) {
      console.error("[genie]", e);
      emit({ type: "error", message: e instanceof Error ? e.message : String(e) });
    } finally {
      clearInterval(ping);
    }
    res.end();
  }));

  app.get("/api/chat/:id", auth, asyncRoute(async (req, res) => {
    const user = (res.locals as AuthedLocals).user;
    const [row] = await db.query<{ id: string }>("SELECT id FROM conversations WHERE id = $1 AND user_id = $2", [String(req.params.id), user.id]);
    if (!row) throw new CommerceError("NOT_FOUND", "No such conversation.", {}, 404);
    const conv = await loadConversation(db, user.id, row.id);
    res.json({ conversation_id: conv.id, messages: conv.state.display, pending: conv.state.pending, totals: conv.state.totals });
  }));

  // -------------------------------------------------------------------------
  // MCP endpoint (M3): Streamable HTTP, stateless, bearer token per user
  // -------------------------------------------------------------------------
  const mcpUnauthorized = (res: Response) => {
    res.setHeader("WWW-Authenticate", 'Bearer realm="twiggy-mcp", error="invalid_token", error_description="Get a token from POST /api/eval/token or the Genie profile page"');
    res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized: send 'Authorization: Bearer <token>'." }, id: null });
  };

  app.post("/mcp", asyncRoute(async (req, res) => {
    const authInfo = await users.authenticate(db, bearer(req));
    if (!authInfo) return mcpUnauthorized(res);
    // Be lenient with simple HTTP clients that don't send the Accept header the spec asks for.
    const accept = String(req.headers.accept ?? "");
    if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
      req.headers.accept = "application/json, text/event-stream";
    }
    const server = createMcpServer(db, authInfo.user);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close().catch(() => undefined);
      server.close().catch(() => undefined);
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }));
  const mcpMethodNotAllowed = (_req: Request, res: Response) =>
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this MCP server is stateless, use POST." }, id: null });
  app.get("/mcp", mcpMethodNotAllowed);
  app.delete("/mcp", mcpMethodNotAllowed);

  // -------------------------------------------------------------------------
  // Web app (built Vite bundle) and errors
  // -------------------------------------------------------------------------
  const index = path.join(config.webDist, "index.html");
  if (fs.existsSync(index)) {
    app.use(express.static(config.webDist, { index: false, maxAge: "1h" }));
    app.use((req, res, next) => {
      if (req.method !== "GET" || req.path.startsWith("/api") || req.path.startsWith("/mcp")) return next();
      res.sendFile(index);
    });
  } else {
    app.get("/", (_req, res) =>
      res.type("text/plain").send("Twiggy API is running. Build the web app (npm run build) to serve Genie here, or run `npm run dev:web`."),
    );
  }

  app.use("/api", (_req, res) => res.status(404).json({ error: "NOT_FOUND", message: "No such endpoint." }));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if ((err as any)?.type === "entity.parse.failed") {
      res.status(400).json({ error: "INVALID_JSON", message: "Request body is not valid JSON." });
      return;
    }
    if (res.headersSent) {
      res.end();
      return;
    }
    sendError(res, err);
  });

  return app;
}
