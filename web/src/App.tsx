import { useCallback, useEffect, useState } from "react";
import { api, type Cart, type Meta, type Order, STATUS_LABEL, type User, getToken, setToken, subscribeEvents } from "./api";
import { Auth } from "./components/Auth";
import { Chat, type Msg } from "./components/Chat";
import { Profile } from "./components/Profile";
import { CartPanel, OrderTracker, type PendingPreview } from "./components/SidePanel";

const STATUS_NOTE: Record<Order["status"], string> = {
  PLACED: "🧾",
  ACCEPTED: "👨‍🍳",
  PREPARING: "🔥",
  OUT_FOR_DELIVERY: "🛵",
  DELIVERED: "🎉",
  CANCELLED: "↩️",
};

export function App() {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [checking, setChecking] = useState(!!getToken());
  const [cart, setCart] = useState<Cart | null>(null);
  const [order, setOrder] = useState<Order | null>(null);
  const [pending, setPending] = useState<PendingPreview | null>(null);
  const [notes, setNotes] = useState<Msg[]>([]);
  const [showProfile, setShowProfile] = useState(false);
  const [showPanel, setShowPanel] = useState(false);

  useEffect(() => {
    api<Meta>("/api/meta").then(setMeta).catch(() => undefined);
    if (!getToken()) return;
    api<{ user: User }>("/api/me")
      .then((r) => setUser(r.user))
      .catch(() => setToken(null))
      .finally(() => setChecking(false));
  }, []);

  const onOrder = useCallback((o: Order) => {
    // Every status change becomes a note in the chat (deduplicated by order and status).
    const id = `n-${o.order_id}-${o.status}`;
    setNotes((n) =>
      n.some((x) => x.id === id)
        ? n
        : [...n, { id, role: "note", text: `${STATUS_NOTE[o.status]} ${o.order_id}: ${STATUS_LABEL[o.status]}${o.status === "OUT_FOR_DELIVERY" ? ` · about ${o.minutes_remaining} min away` : ""}`, at: Date.now() }],
    );
    // The tracker follows the newest order; updates to older orders don't replace it.
    setOrder((prev) => (prev && prev.order_id !== o.order_id && Date.parse(o.placed_at) < Date.parse(prev.placed_at) ? prev : o));
  }, []);

  // Load cart and latest order, then follow live updates (G3).
  useEffect(() => {
    if (!user) return;
    api<Cart>("/api/cart").then(setCart).catch(() => undefined);
    api<{ orders: { order_id: string; status: string }[] }>("/api/orders?limit=1")
      .then(async (r) => {
        const latest = r.orders[0];
        if (latest) setOrder(await api<Order>(`/api/orders/${latest.order_id}`));
      })
      .catch(() => undefined);
    return subscribeEvents((event, data) => {
      if (event === "cart") {
        setCart(data.cart);
      } else if (event === "order") {
        onOrder(data.order);
      }
    });
  }, [user, onOrder]);

  // Keep the countdown of an active order fresh.
  useEffect(() => {
    if (!order || order.status === "DELIVERED" || order.status === "CANCELLED") return;
    const t = setInterval(() => api<Order>(`/api/orders/${order.order_id}`).then(onOrder).catch(() => undefined), 5000);
    return () => clearInterval(t);
  }, [order?.order_id, order?.status, onOrder]);

  async function logout() {
    await api("/api/auth/logout", { method: "POST" }).catch(() => undefined);
    setToken(null);
    localStorage.removeItem("twiggy.conversation");
    setUser(null);
    setCart(null);
    setOrder(null);
    setNotes([]);
  }

  if (checking) return <div className="loading">Loading…</div>;
  if (!user) return <Auth meta={meta} onAuthed={setUser} />;

  const itemCount = cart?.item_count ?? 0;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo">🌿</span> Twiggy <span className="genie-tag">Genie</span>
        </div>
        <div className="top-actions">
          <button className="ghost mobile-only" onClick={() => setShowPanel((s) => !s)}>🛒 {itemCount}</button>
          <button className="ghost" onClick={() => setShowProfile(true)}>👤 {user.name || "Profile"}</button>
          <button className="ghost" onClick={logout}>Log out</button>
        </div>
      </header>
      <main className={`layout ${showPanel ? "panel-open" : ""}`}>
        <Chat
          user={user}
          pending={pending}
          notes={notes}
          genieEnabled={meta?.genie_enabled ?? true}
          onCart={setCart}
          onPending={setPending}
          onOrder={onOrder}
        />
        <aside className="side">
          <CartPanel cart={cart} pending={pending} onChanged={(c) => { setCart(c); setPending(null); }} />
          <OrderTracker order={order} onCancelled={onOrder} />
        </aside>
      </main>
      {showProfile && <Profile user={user} meta={meta} onClose={() => setShowProfile(false)} onSaved={(u) => { setUser(u); setPending(null); }} />}
    </div>
  );
}
