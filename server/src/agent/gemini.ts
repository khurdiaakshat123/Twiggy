/**
 * Minimal streaming client for the Gemini REST API (v1beta) with function calling.
 * No SDK: fewer moving parts, and we keep the model's parts verbatim (including
 * thought signatures) so multi-step tool use works on every Gemini generation.
 */

export interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { name: string; args?: Record<string, unknown>; id?: string };
  functionResponse?: { name: string; response: Record<string, unknown>; id?: string };
}

export interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

export interface FunctionDeclaration {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface Usage {
  input: number;
  output: number;
  thoughts: number;
}

export interface StreamResult {
  parts: GeminiPart[];
  text: string;
  functionCalls: { name: string; args: Record<string, unknown>; id?: string }[];
  usage: Usage;
  finishReason?: string;
  /** The model that answered. */
  model: string;
}

export class GeminiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const BASE = "https://generativelanguage.googleapis.com/v1beta";

function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new Error("aborted"));
    });
  });
}

function retryDelayMs(body: string, attempt: number): number {
  const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(body);
  if (m) return Math.min(Number(m[1]) * 1000 + 500, 65_000);
  return Math.min(2000 * 2 ** attempt, 30_000);
}

export interface StreamOptions {
  apiKey: string;
  /** One model, or a fallback list tried in order when a model is overloaded, out of quota or retired. */
  model: string | string[];
  system: string;
  contents: GeminiContent[];
  tools?: FunctionDeclaration[];
  onText?: (delta: string) => void;
  signal?: AbortSignal;
  maxRetries?: number;
  temperature?: number;
}

export async function streamGemini(opts: StreamOptions): Promise<StreamResult> {
  const body: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: opts.system }] },
    contents: opts.contents,
  };
  if (opts.tools?.length) {
    body.tools = [{ functionDeclarations: opts.tools }];
    body.toolConfig = { functionCallingConfig: { mode: "AUTO" } };
  }
  if (opts.temperature !== undefined) body.generationConfig = { temperature: opts.temperature };

  const { res, model, ctrl } = await openStream(opts, body);

  const parts: GeminiPart[] = [];
  const functionCalls: StreamResult["functionCalls"] = [];
  const usage: Usage = { input: 0, output: 0, thoughts: 0 };
  let text = "";
  let finishReason: string | undefined;

  const handleChunk = (chunk: any) => {
    if (chunk.usageMetadata) {
      usage.input = chunk.usageMetadata.promptTokenCount ?? usage.input;
      usage.output = chunk.usageMetadata.candidatesTokenCount ?? usage.output;
      usage.thoughts = chunk.usageMetadata.thoughtsTokenCount ?? usage.thoughts;
    }
    const cand = chunk.candidates?.[0];
    if (!cand) return;
    if (cand.finishReason) finishReason = cand.finishReason;
    for (const p of (cand.content?.parts ?? []) as GeminiPart[]) {
      if (p.thought) continue; // thought summaries are not shown or replayed
      if (p.functionCall) {
        parts.push(p);
        functionCalls.push({ name: p.functionCall.name, args: p.functionCall.args ?? {}, id: p.functionCall.id });
        continue;
      }
      if (typeof p.text === "string") {
        const last = parts[parts.length - 1];
        if (last && typeof last.text === "string" && !last.functionCall) {
          last.text += p.text;
          if (p.thoughtSignature) last.thoughtSignature = p.thoughtSignature;
        } else {
          parts.push({ text: p.text, ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}) });
        }
        if (p.text) {
          text += p.text;
          opts.onText?.(p.text);
        }
      } else if (p.thoughtSignature && parts.length) {
        parts[parts.length - 1].thoughtSignature = p.thoughtSignature;
      }
    }
  };

  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  // A stream that stops sending is cut off instead of hanging the turn.
  let idle: ReturnType<typeof setTimeout> | undefined;
  for (;;) {
    idle = setTimeout(() => ctrl.abort(), STREAM_IDLE_MS);
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      throw new GeminiError(504, `Gemini stream from ${model} stalled for ${STREAM_IDLE_MS / 1000}s.`);
    } finally {
      clearTimeout(idle);
    }
    const { done, value } = chunk;
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.search(/\r?\n\r?\n/)) !== -1) {
      const event = buf.slice(0, idx);
      buf = buf.slice(idx).replace(/^\r?\n\r?\n/, "");
      const data = event
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .join("");
      if (data) {
        try {
          handleChunk(JSON.parse(data));
        } catch {
          /* ignore malformed keep-alive lines */
        }
      }
    }
  }
  if (buf.trim().startsWith("data:")) {
    try {
      handleChunk(JSON.parse(buf.trim().slice(5)));
    } catch {}
  }
  return { parts: parts.filter((p) => p.functionCall || p.text || p.thoughtSignature), text, functionCalls, usage, finishReason, model };
}

/**
 * Model fallback. The free tier often answers 503 ("high demand") or 429 (per-model quota)
 * for one model while others are fine, so a list is tried in order. The model that worked is
 * preferred for the next 10 minutes so later calls don't pay for the failed attempts again.
 */
const PREFER_MS = 10 * 60_000;
const RESPONSE_TIMEOUT_MS = Number(process.env.GEMINI_RESPONSE_TIMEOUT_MS) || 30_000;
const STREAM_IDLE_MS = Number(process.env.GEMINI_STREAM_IDLE_MS) || 60_000;
const log = (msg: string) => {
  if (process.env.GEMINI_QUIET !== "1") console.warn(`[gemini] ${msg}`);
};
let preferred: { list: string; model: string; until: number } | null = null;

/** Models whose quota is used up for a long time (a daily limit): skipped until it resets. */
const exhaustedUntil = new Map<string, number>();

/** Test hook. */
export function resetModelPreference() {
  preferred = null;
  exhaustedUntil.clear();
}

function orderModels(models: string[]): string[] {
  const p = preferred;
  let ordered = models;
  if (p && p.list === models.join(",") && p.until > Date.now() && models.includes(p.model)) {
    ordered = [p.model, ...models.filter((m) => m !== p.model)];
  }
  const now = Date.now();
  const available = ordered.filter((m) => (exhaustedUntil.get(m) ?? 0) <= now);
  return available.length ? available : ordered; // all used up: try anyway, Google may have reset
}

function retryAfterSeconds(body: string): number | undefined {
  const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(body);
  return m ? Number(m[1]) : undefined;
}

/** Thought signatures are tied to the model that wrote them. Google documents this dummy value
 * for replaying a trace on another model. Used only after a signature error. */
const DUMMY_SIGNATURE = "skip_thought_signature_validator";
function withDummySignatures(body: Record<string, unknown>): Record<string, unknown> {
  const contents = (body.contents as GeminiContent[]).map((c) => ({
    ...c,
    parts: c.parts.map((p) => (p.thoughtSignature ? { ...p, thoughtSignature: DUMMY_SIGNATURE } : p)),
  }));
  return { ...body, contents };
}

async function openStream(
  opts: StreamOptions,
  initialBody: Record<string, unknown>,
): Promise<{ res: Response; model: string; ctrl: AbortController }> {
  const configured = Array.isArray(opts.model) ? opts.model : [opts.model];
  const models = orderModels(configured);
  const maxRetries = opts.maxRetries ?? 5;
  let body = initialBody;
  let signaturesReplaced = false;
  let lastError: GeminiError | null = null;

  for (let mi = 0; mi < models.length; mi++) {
    const model = models[mi];
    const isLast = mi === models.length - 1;
    const url = `${BASE}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    for (let attempt = 0; ; attempt++) {
      // Overloaded models sometimes accept a streaming request and never answer, so the
      // response headers must arrive within RESPONSE_TIMEOUT_MS.
      const ctrl = new AbortController();
      const signal = opts.signal ? AbortSignal.any([opts.signal, ctrl.signal]) : ctrl.signal;
      const timer = setTimeout(() => ctrl.abort(), RESPONSE_TIMEOUT_MS);
      let res: Response;
      try {
        res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": opts.apiKey },
          body: JSON.stringify(body),
          signal,
        });
      } catch (e) {
        if (opts.signal?.aborted) throw e;
        const why = ctrl.signal.aborted ? `no response in ${RESPONSE_TIMEOUT_MS / 1000}s` : e instanceof Error ? e.message : String(e);
        lastError = new GeminiError(504, `Gemini API (${model}): ${why}`);
        if (!isLast) {
          log(`${model}: ${why}; trying ${models[mi + 1]}`);
          break;
        }
        if (attempt >= maxRetries) throw lastError;
        log(`${model}: ${why}; retry ${attempt + 1}/${maxRetries}`);
        await sleep(Math.min(2000 * 2 ** attempt, 30_000), opts.signal);
        continue;
      } finally {
        clearTimeout(timer);
      }
      if (res.ok) {
        if (configured.length > 1) {
          preferred = model === configured[0] ? null : { list: configured.join(","), model, until: Date.now() + PREFER_MS };
        }
        return { res, model, ctrl };
      }
      const text = await res.text();
      let message = text;
      try {
        message = JSON.parse(text)?.error?.message ?? text;
      } catch {}
      lastError = new GeminiError(res.status, `Gemini API ${res.status} (${model}): ${message.slice(0, 500)}`);

      if (res.status === 400 && /signature/i.test(message) && !signaturesReplaced) {
        signaturesReplaced = true;
        body = withDummySignatures(body);
        attempt--;
        continue;
      }
      const retryable = res.status === 429 || res.status === 500 || res.status === 503 || res.status === 504;
      if (!isLast) {
        // Retired model or quota used up: next model now. Overloaded or server error: one quick retry first.
        if (res.status === 429 && (retryAfterSeconds(text) ?? 0) > 300) {
          exhaustedUntil.set(model, Date.now() + retryAfterSeconds(text)! * 1000);
        }
        if (res.status === 404 || res.status === 429 || (retryable && attempt >= 1)) {
          log(`${model} ${res.status} (${message.slice(0, 80)}); trying ${models[mi + 1]}`);
          break;
        }
      }
      if (!retryable || attempt >= maxRetries) throw lastError;
      const wait = isLast ? retryDelayMs(text, attempt) : 1000;
      log(`${model} ${res.status} (${message.slice(0, 80)}); retry ${attempt + 1}/${maxRetries} in ${Math.round(wait / 1000)}s`);
      await sleep(wait, opts.signal);
    }
  }
  throw lastError ?? new GeminiError(0, "No Gemini model configured.");
}

/** Converts a JSON Schema (as MCP lists tools) to the OpenAPI subset Gemini accepts. */
export function toGeminiSchema(s: any): any {
  if (!s || typeof s !== "object") return { type: "string" };
  if (Array.isArray(s.anyOf) || Array.isArray(s.oneOf)) {
    const variants = (s.anyOf ?? s.oneOf) as any[];
    const nonNull = variants.filter((v) => v?.type !== "null");
    const base = nonNull.length === 1 ? toGeminiSchema(nonNull[0]) : { anyOf: nonNull.map(toGeminiSchema) };
    if (s.description) base.description = s.description;
    if (nonNull.length < variants.length) base.nullable = true;
    return base;
  }
  const out: any = {};
  let type = s.type;
  if (Array.isArray(type)) {
    if (type.includes("null")) out.nullable = true;
    type = type.find((t: string) => t !== "null");
  }
  if (s.enum) {
    out.type = "string";
    out.enum = s.enum.map(String);
  } else if (type) {
    out.type = type;
  }
  if (s.description) out.description = String(s.description).slice(0, 1000);
  if (type === "object") {
    const props = s.properties ?? {};
    out.properties = Object.fromEntries(Object.entries(props).map(([k, v]) => [k, toGeminiSchema(v)]));
    if (Array.isArray(s.required) && s.required.length) out.required = s.required;
  }
  if (type === "array") out.items = toGeminiSchema(s.items ?? { type: "string" });
  for (const k of ["minimum", "maximum"] as const) {
    if (typeof s[k] === "number" && Math.abs(s[k]) < 1e9) out[k] = s[k];
  }
  return out;
}

export function toFunctionDeclaration(tool: { name: string; description?: string; inputSchema?: any }): FunctionDeclaration {
  const params = tool.inputSchema ? toGeminiSchema(tool.inputSchema) : undefined;
  const hasProps = params && params.properties && Object.keys(params.properties).length > 0;
  return { name: tool.name, description: tool.description, ...(hasProps ? { parameters: params } : {}) };
}
