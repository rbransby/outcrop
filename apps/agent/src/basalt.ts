/**
 * Basalt's OpenAI-compatible chat API, streamed. Basalt listens on 127.0.0.1 only and needs its API key.
 * Basalt stops generating when the HTTP client goes away, so aborting `signal` is how a run is cancelled.
 */
import type { ChatMessage, ReasoningEffort, Usage } from "@outcrop/protocol";

export interface BasaltTarget {
  url: string;
  apiKey: string;
  model: string;
}

export interface ChatParams {
  messages: ChatMessage[];
  sessionId?: string;
  reasoningEffort?: ReasoningEffort;
  maxTokens?: number;
  signal?: AbortSignal;
}

export type ChatChunk =
  | { kind: "delta"; reasoning?: string; content?: string }
  | { kind: "finish"; reason: string }
  | { kind: "usage"; usage: Usage };

/** Splits a server-sent-events byte stream into the payloads of its `data:` lines, whatever the chunk boundaries. */
export class SseParser {
  private buffer = "";
  private data: string[] = [];

  /** Feeds text; returns the payloads of the events it completed. */
  push(text: string): string[] {
    this.buffer += text;
    const out: string[] = [];
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).replace(/\r$/, "");
      this.buffer = this.buffer.slice(nl + 1);
      if (line === "") {
        if (this.data.length) out.push(this.data.join("\n"));
        this.data = [];
      } else if (line.startsWith("data:")) {
        this.data.push(line.slice(5).replace(/^ /, ""));
      } // comments (":...") and other fields are ignored
    }
    return out;
  }
}

interface OpenAiChunk {
  choices?: { delta?: { content?: string | null; reasoning_content?: string | null }; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | null;
  error?: { message?: string };
}

export function chunksOf(payload: string): ChatChunk[] {
  const c = JSON.parse(payload) as OpenAiChunk;
  if (c.error) throw new Error(`basalt: ${c.error.message ?? "error"}`);
  const out: ChatChunk[] = [];
  for (const choice of c.choices ?? []) {
    const reasoning = choice.delta?.reasoning_content ?? undefined;
    const content = choice.delta?.content ?? undefined;
    if (reasoning || content) {
      const d: ChatChunk = { kind: "delta" };
      if (reasoning) d.reasoning = reasoning;
      if (content) d.content = content;
      out.push(d);
    }
    if (choice.finish_reason) out.push({ kind: "finish", reason: choice.finish_reason });
  }
  if (c.usage) {
    out.push({
      kind: "usage",
      usage: {
        promptTokens: c.usage.prompt_tokens ?? 0,
        completionTokens: c.usage.completion_tokens ?? 0,
        cachedTokens: c.usage.prompt_tokens_details?.cached_tokens ?? 0,
      },
    });
  }
  return out;
}

export async function* streamChat(target: BasaltTarget, params: ChatParams): AsyncGenerator<ChatChunk> {
  const body: Record<string, unknown> = {
    model: target.model,
    messages: params.messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (params.sessionId) body.session_id = params.sessionId;
  if (params.reasoningEffort) body.reasoning_effort = params.reasoningEffort;
  if (params.maxTokens) body.max_tokens = params.maxTokens;

  const init: RequestInit = {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${target.apiKey}` },
    body: JSON.stringify(body),
  };
  if (params.signal) init.signal = params.signal;
  const res = await fetch(`${target.url}/v1/chat/completions`, init);
  if (!res.ok || !res.body) throw new Error(`basalt: HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);

  const parser = new SseParser();
  const decoder = new TextDecoder();
  for await (const bytes of res.body) {
    for (const payload of parser.push(decoder.decode(bytes, { stream: true }))) {
      if (payload === "[DONE]") return;
      yield* chunksOf(payload);
    }
  }
}

export async function health(url: string): Promise<{ ok: boolean; loaded: boolean; percent?: number; raw: unknown }> {
  try {
    const res = await fetch(`${url}/health`);
    const raw = (await res.json()) as { loaded?: boolean; load?: { percent?: number } };
    const out: { ok: boolean; loaded: boolean; percent?: number; raw: unknown } = { ok: res.ok, loaded: raw.loaded === true, raw };
    if (raw.load?.percent !== undefined) out.percent = raw.load.percent;
    return out;
  } catch (e) {
    return { ok: false, loaded: false, raw: String(e) };
  }
}
