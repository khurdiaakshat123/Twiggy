import { useState } from "react";
import { api, type Meta, type User, setToken } from "../api";
import { AllergenPicker, DIET_LABEL } from "./Profile";

export function Auth({ meta, onAuthed }: { meta: Meta | null; onAuthed: (u: User) => void }) {
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [form, setForm] = useState({
    name: "",
    email: "",
    password: "",
    city: "Bengaluru",
    address: "",
    diet: "veg",
    allergens: [] as string[],
    budget: 500,
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof form, v: unknown) => setForm((f) => ({ ...f, [k]: v }));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const out =
        mode === "login"
          ? await api<{ token: string; user: User }>("/api/auth/login", { method: "POST", body: JSON.stringify({ email: form.email, password: form.password }) })
          : await api<{ token: string; user: User }>("/api/auth/signup", { method: "POST", body: JSON.stringify(form) });
      setToken(out.token);
      onAuthed(out.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth">
      <div className="auth-hero">
        <div className="brand big">
          <span className="logo">🌿</span> Twiggy <span className="genie-tag">Genie</span>
        </div>
        <h1>Tell Genie what you're craving.</h1>
        <p>"Something spicy under ₹300 in 30 minutes, no peanuts." Genie searches, builds the cart and orders only when you say yes, within your diet and allergies.</p>
        <ul className="hero-points">
          <li>Your diet and allergies are checked on every dish, by the server</li>
          <li>Nothing is ordered without your explicit yes</li>
          <li>Live tracking right in the chat</li>
        </ul>
      </div>
      <form className="card auth-card" onSubmit={submit}>
        <div className="tabs">
          <button type="button" className={mode === "login" ? "active" : ""} onClick={() => setMode("login")}>Log in</button>
          <button type="button" className={mode === "signup" ? "active" : ""} onClick={() => setMode("signup")}>Sign up</button>
        </div>
        {mode === "signup" && (
          <label>
            Name
            <input value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="Your name" autoComplete="name" />
          </label>
        )}
        <label>
          Email
          <input type="email" required value={form.email} onChange={(e) => set("email", e.target.value)} autoComplete="email" />
        </label>
        <label>
          Password
          <input type="password" required minLength={6} value={form.password} onChange={(e) => set("password", e.target.value)} autoComplete={mode === "login" ? "current-password" : "new-password"} />
        </label>
        {mode === "signup" && (
          <>
            <div className="row">
              <label>
                City
                <select value={form.city} onChange={(e) => set("city", e.target.value)}>
                  {(meta?.cities ?? ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"]).map((c) => <option key={c}>{c}</option>)}
                </select>
              </label>
              <label>
                Budget (₹)
                <input type="number" min={50} step={50} value={form.budget} onChange={(e) => set("budget", Number(e.target.value))} />
              </label>
            </div>
            <label>
              Delivery address
              <input value={form.address} onChange={(e) => set("address", e.target.value)} placeholder="Flat, street, area (optional)" autoComplete="street-address" />
            </label>
            <label>
              Diet
              <select value={form.diet} onChange={(e) => set("diet", e.target.value)}>
                {Object.entries(DIET_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </label>
            <div className="field">
              <span>Allergies</span>
              <AllergenPicker options={meta?.allergens ?? []} value={form.allergens} onChange={(v) => set("allergens", v)} />
            </div>
          </>
        )}
        {error && <div className="error">{error}</div>}
        <button className="primary wide" disabled={busy}>{busy ? "Please wait…" : mode === "login" ? "Log in" : "Create account"}</button>
      </form>
    </div>
  );
}
