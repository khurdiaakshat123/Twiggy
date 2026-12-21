import { useState } from "react";
import { api, type Meta, type User } from "../api";

export const DIET_LABEL: Record<string, string> = {
  veg: "Vegetarian",
  jain: "Jain",
  eggetarian: "Eggetarian",
  nonveg: "Non-vegetarian",
};

export const ALLERGEN_LABEL: Record<string, string> = {
  dairy: "Dairy",
  gluten: "Gluten",
  soy: "Soy",
  peanut: "Peanut",
  tree_nut: "Tree nuts",
  egg: "Egg",
  shellfish: "Shellfish",
};

export function AllergenPicker({ options, value, onChange }: { options: string[]; value: string[]; onChange: (v: string[]) => void }) {
  const list = options.length ? options : Object.keys(ALLERGEN_LABEL);
  return (
    <div className="chips">
      {list.map((a) => {
        const on = value.includes(a);
        return (
          <button type="button" key={a} className={`chip ${on ? "on" : ""}`} onClick={() => onChange(on ? value.filter((x) => x !== a) : [...value, a])}>
            {on ? "✕ " : "+ "}
            {ALLERGEN_LABEL[a] ?? a}
          </button>
        );
      })}
    </div>
  );
}

export function Profile({ user, meta, onClose, onSaved }: { user: User; meta: Meta | null; onClose: () => void; onSaved: (u: User) => void }) {
  const [form, setForm] = useState({ ...user });
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [mcpToken, setMcpToken] = useState<string | null>(null);
  const set = (k: keyof User, v: unknown) => setForm((f) => ({ ...f, [k]: v }));
  const mcpUrl = meta?.mcp_url ?? `${location.origin}/mcp`;

  async function save() {
    setSaving(true);
    setMsg(null);
    try {
      const { user: u } = await api<{ user: User }>("/api/me", {
        method: "PUT",
        body: JSON.stringify({ name: form.name, city: form.city, address: form.city !== user.city && form.address === user.address ? "" : form.address, diet: form.diet, allergens: form.allergens, budget: form.budget }),
      });
      onSaved(u);
      setForm({ ...u });
      setMsg("Saved.");
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  async function newToken() {
    const out = await api<{ token: string }>("/api/me/mcp-token", { method: "POST", body: JSON.stringify({ label: "Claude Desktop / Cursor" }) });
    setMcpToken(out.token);
  }

  const desktopConfig = mcpToken
    ? JSON.stringify(
        {
          mcpServers: {
            twiggy: {
              command: "npx",
              args: ["-y", "mcp-remote", mcpUrl, "--header", "Authorization:${AUTH_HEADER}"],
              env: { AUTH_HEADER: `Bearer ${mcpToken}` },
            },
          },
        },
        null,
        2,
      )
    : "";

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal card" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Profile">
        <div className="modal-head">
          <h2>Your profile</h2>
          <button className="ghost" onClick={onClose} aria-label="Close">✕</button>
        </div>
        <div className="row">
          <label>
            Name
            <input value={form.name} onChange={(e) => set("name", e.target.value)} />
          </label>
          <label>
            City
            <select value={form.city} onChange={(e) => set("city", e.target.value)}>
              {(meta?.cities ?? []).map((c) => <option key={c}>{c}</option>)}
            </select>
          </label>
        </div>
        <label>
          Delivery address
          <input value={form.address} onChange={(e) => set("address", e.target.value)} />
        </label>
        <div className="row">
          <label>
            Diet
            <select value={form.diet} onChange={(e) => set("diet", e.target.value)}>
              {Object.entries(DIET_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <label>
            Default budget (₹)
            <input type="number" min={50} step={50} value={form.budget} onChange={(e) => set("budget", Number(e.target.value))} />
          </label>
        </div>
        <div className="field">
          <span>Allergies</span>
          <AllergenPicker options={meta?.allergens ?? []} value={form.allergens} onChange={(v) => set("allergens", v)} />
        </div>
        <div className="modal-actions">
          {msg && <span className="muted">{msg}</span>}
          <button className="primary" onClick={save} disabled={saving}>{saving ? "Saving…" : "Save profile"}</button>
        </div>

        <hr />
        <h3>Use Twiggy from Claude, Cursor or any MCP client</h3>
        <p className="muted small">
          MCP endpoint: <code>{mcpUrl}</code> (Streamable HTTP). Each token acts as you, with your diet, allergies and address enforced.
        </p>
        {!mcpToken ? (
          <button onClick={newToken}>Create an MCP token</button>
        ) : (
          <>
            <p className="small">Your token (shown once, keep it secret):</p>
            <pre className="code">{mcpToken}</pre>
            <p className="small">Claude Desktop: add this to <code>claude_desktop_config.json</code> and restart.</p>
            <pre className="code">{desktopConfig}</pre>
            <p className="small muted">MCP Inspector: transport "Streamable HTTP", URL above, header <code>Authorization: Bearer &lt;token&gt;</code>.</p>
          </>
        )}
      </div>
    </div>
  );
}
