import { useEffect, useState } from "react";
import { api, type Cart, type Order, STATUS_LABEL, rupees } from "../api";

const VEG_DOT: Record<string, string> = { veg: "dot veg", egg: "dot egg", nonveg: "dot nonveg" };

export interface PendingPreview {
  confirmation_id: string;
  total: number;
  high_value: boolean;
  expires_at: number;
}

export function CartPanel({ cart, pending, onChanged }: { cart: Cart | null; pending: PendingPreview | null; onChanged: (c: Cart) => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [pending]);

  async function setQty(dishId: string, quantity: number) {
    setBusy(true);
    setErr(null);
    try {
      const out = await api<{ cart: Cart }>(`/api/cart/items/${dishId}`, { method: "PATCH", body: JSON.stringify({ quantity }) });
      onChanged(out.cart);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function clear() {
    setBusy(true);
    try {
      onChanged((await api<{ cart: Cart }>("/api/cart", { method: "DELETE" })).cart);
    } finally {
      setBusy(false);
    }
  }

  const left = pending ? Math.max(0, Math.round((pending.expires_at - now) / 1000)) : 0;

  return (
    <section className="card panel" aria-label="Cart">
      <div className="panel-head">
        <h2>🛒 Cart</h2>
        {cart && cart.items.length > 0 && (
          <button className="ghost small" onClick={clear} disabled={busy}>Clear</button>
        )}
      </div>
      {!cart || cart.items.length === 0 ? (
        <p className="muted empty">Your cart is empty. Ask Genie for something tasty.</p>
      ) : (
        <>
          <div className="cart-restaurant">
            {cart.restaurant?.name} <span className="muted small">· {cart.restaurant?.id}</span>
          </div>
          <ul className="cart-items">
            {cart.items.map((i) => (
              <li key={i.dish_id}>
                <span className={VEG_DOT[i.veg_type] ?? "dot"} title={i.veg_type} />
                <div className="ci-name">
                  {i.name}
                  <div className="muted small">
                    {rupees(i.unit_price)} · {"🌶".repeat(Math.max(0, i.spice_level)) || "mild"}
                    {i.allergens.length ? ` · ${i.allergens.join(", ")}` : ""}
                  </div>
                </div>
                <div className="qty">
                  <button onClick={() => setQty(i.dish_id, i.quantity - 1)} disabled={busy} aria-label={`Remove one ${i.name}`}>−</button>
                  <span>{i.quantity}</span>
                  <button onClick={() => setQty(i.dish_id, i.quantity + 1)} disabled={busy} aria-label={`Add one ${i.name}`}>+</button>
                </div>
                <div className="ci-total">{rupees(i.line_total)}</div>
              </li>
            ))}
          </ul>
          <div className="cart-total">
            <span>Total</span>
            <strong>{rupees(cart.total)}</strong>
          </div>
          {cart.eta_minutes !== null && <div className="muted small">Arrives in about {cart.eta_minutes} min</div>}
          {cart.warnings.map((w) => (
            <div key={w} className={`warn ${cart.high_value ? "strong" : ""}`}>{w}</div>
          ))}
          {pending && left > 0 && (
            <div className="pending">
              <strong>Waiting for your yes</strong>
              <div className="small">
                Preview {pending.confirmation_id} · {rupees(pending.total)}
                {pending.high_value ? " · needs two confirmations" : ""} · expires in {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
              </div>
            </div>
          )}
        </>
      )}
      {err && <div className="error small">{err}</div>}
    </section>
  );
}

const FLOW: Order["status"][] = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];

export function OrderTracker({ order, onCancelled }: { order: Order | null; onCancelled: (o: Order) => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!order) return null;
  const idx = FLOW.indexOf(order.status);
  const cancelled = order.status === "CANCELLED";

  async function cancel() {
    if (!order || !confirm(`Cancel order ${order.order_id}?`)) return;
    setBusy(true);
    setErr(null);
    try {
      onCancelled(await api<Order>(`/api/orders/${order.order_id}/cancel`, { method: "POST", body: "{}" }));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card panel" aria-label="Order tracking">
      <div className="panel-head">
        <h2>🛵 Order {order.order_id}</h2>
        <span className={`badge ${cancelled ? "red" : order.status === "DELIVERED" ? "green" : "orange"}`}>{STATUS_LABEL[order.status]}</span>
      </div>
      <div className="muted small">
        {order.restaurant.name} · {rupees(order.total)} · {order.items.map((i) => `${i.quantity}× ${i.name}`).join(", ")}
      </div>
      {!cancelled && (
        <ol className="steps">
          {FLOW.map((s, i) => {
            const at = order.timeline.find((t) => t.status === s)?.at;
            return (
              <li key={s} className={i < idx || order.status === "DELIVERED" ? "done" : i === idx ? "current" : ""}>
                <span className="step-dot" />
                <span>{STATUS_LABEL[s]}</span>
                {at && <span className="muted small">{new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>}
              </li>
            );
          })}
        </ol>
      )}
      {order.status !== "DELIVERED" && !cancelled && (
        <div className="small">About {order.minutes_remaining} min to go (simulated time runs fast)</div>
      )}
      {order.can_cancel && (
        <button className="danger small" onClick={cancel} disabled={busy}>Cancel order</button>
      )}
      {err && <div className="error small">{err}</div>}
    </section>
  );
}
