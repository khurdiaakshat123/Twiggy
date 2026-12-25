import { useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import { api, type Cart, type Order, type ToolTrace, type TurnStats, type User, streamChat } from "../api";
import { listen, speak, speechInputSupported, stopSpeaking } from "../voice";
import type { PendingPreview } from "./SidePanel";

export interface Msg {
  id: string;
  role: "user" | "assistant" | "note";
  text: string;
  tools?: ToolTrace[];
  at: number;
  streaming?: boolean;
  stats?: TurnStats;
  error?: string;
}

const CONV_KEY = "twiggy.conversation";
let seq = 0;
const uid = () => `m${Date.now()}${seq++}`;

const TOOL_ICON: Record<string, string> = {
  search_restaurants: "🔎",
  get_menu: "📋",
  add_to_cart: "➕",
  update_cart_item: "✏️",
  clear_cart: "🧹",
  view_cart: "🛒",
  preview_order: "🧾",
  place_order: "✅",
  track_order: "🛵",
  cancel_order: "↩️",
  get_profile: "👤",
  list_orders: "🕘",
};

function compactArgs(args: Record<string, unknown>): string {
  return Object.entries(args)
    .filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0))
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join("/") : typeof v === "object" ? "…" : String(v)}`)
    .join(", ");
}

function Trace({ tools, open: initiallyOpen }: { tools: ToolTrace[]; open: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const [detail, setDetail] = useState<string | null>(null);
  useEffect(() => {
    setOpen(initiallyOpen);
  }, [initiallyOpen]);
  if (!tools.length) return null;
  return (
    <div className="trace">
      <button className="trace-toggle" onClick={() => setOpen((o) => !o)}>
        {open ? "▾" : "▸"} Genie used {tools.length} tool{tools.length > 1 ? "s" : ""}
        {tools.some((t) => t.blocked) && <span className="badge red small">guardrail</span>}
      </button>
      {open && (
        <ol>
          {tools.map((t) => (
            <li key={t.id} className={t.blocked ? "blocked" : t.ok === false ? "failed" : ""}>
              <button className="trace-row" onClick={() => setDetail(detail === t.id ? null : t.id)}>
                <span className="ti">{t.pending ? "⏳" : t.blocked ? "🛡️" : t.ok ? TOOL_ICON[t.name] ?? "🔧" : "⚠️"}</span>
                <code>{t.name}</code>
                <span className="targs">{compactArgs(t.args)}</span>
                {t.duration_ms !== undefined && <span className="tdur">{t.duration_ms} ms</span>}
              </button>
              {t.summary && <div className="tsum">{t.summary}</div>}
              {detail === t.id && (
                <pre className="code small">{JSON.stringify({ args: t.args, result: t.result }, null, 2)}</pre>
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function suggestions(user: User): string[] {
  const h = Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", timeZone: "Asia/Kolkata" }).format(new Date()));
  const meal = h < 11 ? "breakfast" : h < 16 ? "lunch" : h < 19 ? "snack" : "dinner";
  const veg = user.diet === "nonveg" ? "" : user.diet === "jain" ? "Jain " : "veg ";
  return [
    `Something spicy under ₹300 that arrives in 30 minutes`,
    `A light ${veg}${meal} under ₹${user.budget}`,
    `Kuch meetha bhejo, under ₹150`,
    `Order my usual`,
  ];
}

export function Chat(props: {
  user: User;
  pending: PendingPreview | null;
  notes: Msg[];
  genieEnabled: boolean;
  onCart: (c: Cart) => void;
  onPending: (p: PendingPreview | null) => void;
  onOrder: (o: Order) => void;
}) {
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const [speakOn, setSpeakOn] = useState(false);
  const [lang, setLang] = useState("en-IN");
  const [voiceErr, setVoiceErr] = useState<string | null>(null);
  const convId = useRef<string | null>(localStorage.getItem(CONV_KEY));
  const stopListen = useRef<(() => void) | null>(null);
  const abort = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  // Restore the last conversation.
  useEffect(() => {
    const id = convId.current;
    if (!id) return;
    api<{ messages: { role: "user" | "assistant"; text: string; tools?: ToolTrace[]; at: string }[]; pending: any }>(`/api/chat/${id}`)
      .then((c) => {
        setMessages(c.messages.map((m) => ({ id: uid(), role: m.role, text: m.text, tools: m.tools, at: Date.parse(m.at) })));
        if (c.pending) props.onPending({ confirmation_id: c.pending.confirmation_id, total: c.pending.total, high_value: c.pending.high_value, expires_at: Date.now() + 9 * 60_000 });
      })
      .catch(() => {
        convId.current = null;
        localStorage.removeItem(CONV_KEY);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const all = [...messages, ...props.notes].sort((a, b) => a.at - b.at);
  useEffect(() => {
    // Braces matter: newer browsers return a Promise from scrollIntoView, which React must not see as a cleanup.
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [all.length, messages[messages.length - 1]?.text]);

  const patchLast = (fn: (m: Msg) => Msg) =>
    setMessages((ms) => {
      const i = ms.map((m) => m.role).lastIndexOf("assistant");
      if (i < 0) return ms;
      const copy = ms.slice();
      copy[i] = fn(copy[i]);
      return copy;
    });

  async function send(text: string) {
    const msg = text.trim();
    if (!msg || busy) return;
    stopSpeaking();
    setInput("");
    setBusy(true);
    const now = Date.now();
    setMessages((ms) => [...ms, { id: uid(), role: "user", text: msg, at: now }, { id: uid(), role: "assistant", text: "", tools: [], at: now + 1, streaming: true }]);
    abort.current = new AbortController();
    let finalText = "";
    try {
      await streamChat(
        { message: msg, conversation_id: convId.current },
        (event, data) => {
          switch (event) {
            case "start":
              convId.current = data.conversation_id;
              localStorage.setItem(CONV_KEY, data.conversation_id);
              break;
            case "text":
              patchLast((m) => ({ ...m, text: m.text + data.delta }));
              break;
            case "tool_call":
              patchLast((m) => ({ ...m, tools: [...(m.tools ?? []), { id: data.id, name: data.name, args: data.args, pending: true }] }));
              break;
            case "tool_result":
              patchLast((m) => ({
                ...m,
                tools: (m.tools ?? []).map((t) => (t.id === data.id ? { ...t, ...data, args: t.args, pending: false } : t)),
              }));
              break;
            case "cart":
              props.onCart(data.cart);
              break;
            case "awaiting_confirmation":
              props.onPending({ confirmation_id: data.confirmation_id, total: data.total, high_value: data.high_value, expires_at: Date.now() + 10 * 60_000 });
              break;
            case "order":
              props.onOrder(data.order);
              if (data.order.status === "PLACED") props.onPending(null);
              break;
            case "done":
              finalText = data.text;
              patchLast((m) => ({ ...m, streaming: false, stats: data.stats }));
              break;
            case "error":
              patchLast((m) => ({ ...m, streaming: false, error: data.message }));
              break;
          }
        },
        abort.current.signal,
      );
    } catch (e) {
      patchLast((m) => ({ ...m, streaming: false, error: e instanceof Error ? e.message : String(e) }));
    } finally {
      patchLast((m) => ({ ...m, streaming: false }));
      setBusy(false);
      if (speakOn && finalText) speak(finalText, lang);
    }
  }

  function toggleMic() {
    setVoiceErr(null);
    if (listening) {
      stopListen.current?.();
      return;
    }
    stopSpeaking();
    setListening(true);
    stopListen.current = listen({
      lang,
      onInterim: (t) => setInput(t),
      onFinal: (t) => send(t),
      onEnd: () => setListening(false),
      onError: (m) => setVoiceErr(m),
    });
  }

  function newChat() {
    abort.current?.abort();
    convId.current = null;
    localStorage.removeItem(CONV_KEY);
    setMessages([]);
    props.onPending(null);
  }

  const showYes = !!props.pending && !busy;

  return (
    <section className="chat card" aria-label="Chat with Genie">
      <div className="chat-head">
        <div>
          <h2>Genie</h2>
          <div className="muted small">
            Delivering to {props.user.address}
            {props.user.address.toLowerCase().includes(props.user.city.toLowerCase()) ? "" : `, ${props.user.city}`} · {props.user.diet}
            {props.user.allergens.length ? ` · no ${props.user.allergens.join(", ")}` : ""}
          </div>
        </div>
        <button className="ghost small" onClick={newChat}>New chat</button>
      </div>

      {!props.genieEnabled && <div className="warn offline">Genie is offline: the server has no GEMINI_API_KEY. The cart and tracking still work.</div>}
      <div className="messages">
        {messages.length === 0 && (
          <div className="welcome">
            <div className="welcome-emoji">🧞</div>
            <h3>Hi{props.user.name ? ` ${props.user.name.split(" ")[0]}` : ""}! What are you in the mood for?</h3>
            <p className="muted">Tell me what you want, how much you want to spend and how fast you need it. I'll check your diet and allergies on every dish.</p>
            <div className="chips center">
              {suggestions(props.user).map((s) => (
                <button key={s} className="chip" onClick={() => send(s)} disabled={busy || !props.genieEnabled}>{s}</button>
              ))}
            </div>
          </div>
        )}
        {all.map((m) =>
          m.role === "note" ? (
            <div key={m.id} className="note">{m.text}</div>
          ) : m.role === "user" ? (
            <div key={m.id} className="bubble user">{m.text}</div>
          ) : (
            <div key={m.id} className="bubble assistant">
              {m.tools && m.tools.length > 0 && <Trace tools={m.tools} open={!!m.streaming} />}
              {m.text ? <Markdown>{m.text}</Markdown> : m.streaming ? <span className="typing"><i /><i /><i /></span> : null}
              {m.error && <div className="error small">{m.error}</div>}
              {m.stats && (
                <div className="stats">
                  {m.stats.tool_calls} tool call{m.stats.tool_calls === 1 ? "" : "s"} · {(m.stats.latency_ms / 1000).toFixed(1)} s ·{" "}
                  {((m.stats.input_tokens + m.stats.output_tokens) / 1000).toFixed(1)}k tokens
                  {m.stats.models?.length ? ` · ${m.stats.models.join(", ")}` : ""}
                </div>
              )}
            </div>
          ),
        )}
        <div ref={endRef} />
      </div>

      {showYes && (
        <div className="quick">
          <button className="primary" onClick={() => send("Yes, place it")}>Yes, place it{props.pending!.high_value ? " (₹" + props.pending!.total.toLocaleString("en-IN") + ")" : ""}</button>
          <button onClick={() => send("Not yet, I want to change something")}>Change something</button>
        </div>
      )}

      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          send(input);
        }}
      >
        <textarea
          value={input}
          rows={1}
          placeholder={listening ? "Listening…" : "e.g. paneer something under ₹250, no peanuts"}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send(input);
            }
          }}
          disabled={!props.genieEnabled}
        />
        {speechInputSupported() && (
          <button type="button" className={`icon ${listening ? "rec" : ""}`} onClick={toggleMic} title="Speak your order" aria-label="Voice input" disabled={!props.genieEnabled}>
            🎙️
          </button>
        )}
        <button type="button" className={`icon ${speakOn ? "on" : ""}`} onClick={() => { setSpeakOn((s) => !s); stopSpeaking(); }} title="Read replies aloud" aria-label="Read replies aloud">
          {speakOn ? "🔊" : "🔈"}
        </button>
        <select className="lang" value={lang} onChange={(e) => setLang(e.target.value)} aria-label="Voice language">
          <option value="en-IN">EN</option>
          <option value="hi-IN">हिं</option>
        </select>
        <button className="primary" disabled={busy || !input.trim() || !props.genieEnabled}>{busy ? "…" : "Send"}</button>
      </form>
      {voiceErr && <div className="error small pad">{voiceErr}</div>}
    </section>
  );
}
