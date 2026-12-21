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
  model: string;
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

  const url = `${BASE}/models/${encodeURIComponent(opts.model)}:streamGenerateContent?alt=sse`;
  const maxRetries = opts.maxRetries ?? 5;
  let res: Response | null = null;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": opts.apiKey },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
    if (res.ok) break;
    const text = await res.text();
    const retryable = res.status === 429 || res.status === 500 || res.status === 503 || res.status === 504;
    if (!retryable || attempt >= maxRetries) {
      let message = text;
      try {
        message = JSON.parse(text)?.error?.message ?? text;
      } catch {}
      throw new GeminiError(res.status, `Gemini API ${res.status}: ${message.slice(0, 500)}`);
    }
    await sleep(retryDelayMs(text, attempt), opts.signal);
  }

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

  const reader = res!.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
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
  return { parts: parts.filter((p) => p.functionCall || p.text || p.thoughtSignature), text, functionCalls, usage, finishReason };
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
