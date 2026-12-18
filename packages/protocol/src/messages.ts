/**
 * The messages inside envelopes. M0 carries just enough for the spike: one chat turn streamed back, and cancel.
 * M1 grows this into the full set in PLAN.md §4 (conversations, resume, chunking) with schema validation.
 */

/** The Supabase Realtime broadcast event that carries envelopes. */
export const BROADCAST_EVENT = "m";

/** Each device has its own private channel, named after its Supabase user id. */
export function topicFor(supabaseUserId: string): string {
  return `outcrop:${supabaseUserId}`;
}

export type Role = "system" | "user" | "assistant";
export interface ChatMessage {
  role: Role;
  content: string;
}

export type ReasoningEffort = "none" | "low" | "medium" | "high";

export interface ChatArgs {
  messages: ChatMessage[];
  /** Sent to basalt as `session_id`, so a conversation's KV cache is reused between turns. */
  sessionId: string;
  reasoningEffort?: ReasoningEffort;
}

export type Request =
  | { t: "req"; id: string; op: "ping"; args: Record<string, never> }
  | { t: "req"; id: string; op: "chat"; args: ChatArgs }
  | { t: "req"; id: string; op: "run.cancel"; args: { runId: string } }
  /** Adds a remote device. The PC answers this only from a local device, i.e. this PC's own browser. */
  | { t: "req"; id: string; op: "devices.add"; args: { name: string } };

/** The answer to `devices.add`: the new device's enrolment link and that link as an SVG QR code. */
export interface DeviceAdded {
  name: string;
  link: string;
  qrSvg: string;
  /** Set when the link won't work from another device yet, e.g. the web app isn't hosted. */
  warning?: string;
}

/** Device names: letters, digits and dashes, up to 32. */
export const DEVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/;

/** A request without the `t` and `id` that the sender adds. */
export type RequestBody = Request extends infer R ? (R extends Request ? Omit<R, "t" | "id"> : never) : never;

export type Response =
  | { t: "res"; id: string; ok: true; data: unknown }
  | { t: "res"; id: string; ok: false; error: string };

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
}

export type RunEvent =
  | { t: "ev"; kind: "run.delta"; runId: string; seq: number; reasoning?: string; content?: string }
  | { t: "ev"; kind: "run.done"; runId: string; seq: number; finish: string; usage?: Usage }
  | { t: "ev"; kind: "run.error"; runId: string; seq: number; error: string };

/** What a device sends. */
export type Upstream = Request;
/** What the PC sends. */
export type Downstream = Response | RunEvent;

const ROLES = new Set<string>(["system", "user", "assistant"]);
const EFFORTS = new Set<string>(["none", "low", "medium", "high"]);

/** The request in `x`, or null if it isn't a well-formed one. The PC runs every decrypted upstream message through this. */
export function parseRequest(x: unknown): Request | null {
  if (typeof x !== "object" || x === null) return null;
  const r = x as Record<string, unknown>;
  if (r.t !== "req" || typeof r.id !== "string" || r.id.length > 64) return null;
  const args = r.args as Record<string, unknown> | undefined;
  if (typeof args !== "object" || args === null) return null;
  switch (r.op) {
    case "ping":
      return { t: "req", id: r.id, op: "ping", args: {} };
    case "run.cancel":
      return typeof args.runId === "string" ? { t: "req", id: r.id, op: "run.cancel", args: { runId: args.runId } } : null;
    case "devices.add":
      return typeof args.name === "string" && DEVICE_NAME.test(args.name)
        ? { t: "req", id: r.id, op: "devices.add", args: { name: args.name } }
        : null;
    case "chat": {
      const { messages, sessionId, reasoningEffort } = args;
      if (!Array.isArray(messages) || messages.length === 0 || typeof sessionId !== "string") return null;
      const clean: ChatMessage[] = [];
      for (const m of messages) {
        if (typeof m !== "object" || m === null) return null;
        const { role, content } = m as Record<string, unknown>;
        if (typeof role !== "string" || !ROLES.has(role) || typeof content !== "string") return null;
        clean.push({ role: role as Role, content });
      }
      if (reasoningEffort !== undefined && (typeof reasoningEffort !== "string" || !EFFORTS.has(reasoningEffort))) return null;
      const chat: ChatArgs = { messages: clean, sessionId };
      if (reasoningEffort !== undefined) chat.reasoningEffort = reasoningEffort as ReasoningEffort;
      return { t: "req", id: r.id, op: "chat", args: chat };
    }
    default:
      return null;
  }
}
