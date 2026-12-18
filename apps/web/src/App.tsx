import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { randomId, type ChatMessage, type Enrolment, type ReasoningEffort, type RunEvent } from "@outcrop/protocol";
import { forgetDevice } from "./device.ts";
import { Link, type LinkStatus } from "./link.ts";
import type { Transport } from "./transport.ts";
import { AddDevice } from "./AddDevice.tsx";

interface Turn {
  role: "user" | "assistant";
  content: string;
  reasoning: string;
  runId?: string;
  status?: "waiting" | "streaming" | "done" | "cancelled" | "error";
  sentAt?: number;
  firstAt?: number;
  lastSeq?: number;
  missed?: number;
  note?: string;
}

const STATUS_TEXT: Record<LinkStatus, string> = {
  connecting: "connecting…",
  "pc-offline": "PC offline",
  ready: "PC online",
  error: "connection error",
};

interface AppProps {
  enrolment: Enrolment;
  createTransport: () => Transport;
  /** The command that brings the PC's side up, shown while it's offline. */
  startHint: string;
}

export function App({ enrolment, createTransport, startHint }: AppProps) {
  const [status, setStatus] = useState<LinkStatus>("connecting");
  const [statusDetail, setStatusDetail] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState("");
  const [effort, setEffort] = useState<ReasoningEffort>("low");
  const [adding, setAdding] = useState(false);
  const linkRef = useRef<Link | null>(null);
  const sessionId = useRef(`web-${randomId()}`);
  const known = useRef(new Set<string>()); // run ids this page has been given
  const early = useRef(new Map<string, RunEvent[]>()); // events that arrived before their run's id
  const bottom = useRef<HTMLDivElement>(null);

  const apply = (ev: RunEvent) => {
    if (!known.current.has(ev.runId)) {
      early.current.set(ev.runId, [...(early.current.get(ev.runId) ?? []), ev]);
      return;
    }
    setTurns((ts) => {
      const i = ts.findIndex((t) => t.runId === ev.runId);
      if (i < 0) return ts;
      const t = { ...ts[i]! };
      const gap = ev.seq - (t.lastSeq ?? 0) - 1;
      if (gap > 0) t.missed = (t.missed ?? 0) + gap;
      t.lastSeq = Math.max(t.lastSeq ?? 0, ev.seq);
      if (ev.kind === "run.delta") {
        t.firstAt ??= performance.now();
        t.status = "streaming";
        t.reasoning += ev.reasoning ?? "";
        t.content += ev.content ?? "";
      } else if (ev.kind === "run.done") {
        t.status = ev.finish === "cancelled" ? "cancelled" : "done";
        const ttft = t.firstAt && t.sentAt ? ((t.firstAt - t.sentAt) / 1000).toFixed(2) : "?";
        const total = t.sentAt ? ((performance.now() - t.sentAt) / 1000).toFixed(1) : "?";
        const u = ev.usage;
        t.note = `first token ${ttft} s · ${total} s total`
          + (u ? ` · ${u.completionTokens} tokens · ${u.cachedTokens}/${u.promptTokens} prompt tokens cached` : "")
          + (t.missed ? ` · ${t.missed} updates lost` : "");
      } else {
        t.status = "error";
        t.note = ev.error;
      }
      const next = [...ts];
      next[i] = t;
      return next;
    });
  };

  useEffect(() => {
    const link = new Link(enrolment, createTransport());
    linkRef.current = link;
    link.onStatus = (s, detail) => {
      setStatus(s);
      setStatusDetail(detail ?? "");
    };
    link.onEvent = apply;
    void link.connect();
    return () => void link.disconnect();
  }, [enrolment, createTransport]);

  useEffect(() => {
    // Braces matter: newer browsers return a promise from scrollIntoView, and React would call it as the cleanup.
    void bottom.current?.scrollIntoView({ block: "end" });
  }, [turns]);

  const busy = turns.some((t) => t.status === "waiting" || t.status === "streaming");
  const running = turns.find((t) => t.status === "streaming" || t.status === "waiting");

  async function send() {
    const text = draft.trim();
    const link = linkRef.current;
    if (!text || !link || busy || status !== "ready") return;
    setDraft("");
    const history: ChatMessage[] = turns
      .filter((t) => t.status !== "error" && t.content)
      .map((t) => ({ role: t.role, content: t.content }));
    history.push({ role: "user", content: text });
    const sentAt = performance.now();
    setTurns((ts) => [...ts, { role: "user", content: text, reasoning: "" }, { role: "assistant", content: "", reasoning: "", status: "waiting", sentAt }]);
    try {
      const data = (await link.request({ op: "chat", args: { messages: history, sessionId: sessionId.current, reasoningEffort: effort } })) as {
        runId: string;
      };
      known.current.add(data.runId);
      setTurns((ts) => ts.map((t) => (t.status === "waiting" && !t.runId ? { ...t, runId: data.runId } : t)));
      for (const ev of early.current.get(data.runId) ?? []) apply(ev);
      early.current.delete(data.runId);
    } catch (e) {
      setTurns((ts) => ts.map((t) => (t.status === "waiting" && !t.runId ? { ...t, status: "error", note: String(e) } : t)));
    }
  }

  async function stop() {
    if (running?.runId) await linkRef.current?.request({ op: "run.cancel", args: { runId: running.runId } }).catch(() => {});
  }

  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void send();
    }
  }

  async function forget() {
    if (!confirm("Forget this device? You'll need a new enrolment link to use outcrop here again.")) return;
    await linkRef.current?.signOut();
    forgetDevice();
    location.reload();
  }

  return (
    <div className="app">
      <header>
        <span className="brand">outcrop</span>
        <span className={`status ${status}`} title={statusDetail}>
          <span className="dot" /> {STATUS_TEXT[status]}
        </span>
        <select value={effort} onChange={(e) => setEffort(e.target.value as ReasoningEffort)} aria-label="Thinking">
          <option value="none">no thinking</option>
          <option value="low">think a little</option>
          <option value="medium">think more</option>
          <option value="high">think hard</option>
        </select>
      </header>

      <main>
        {turns.length === 0 && (
          <p className="empty">
            {status === "pc-offline" ? "The PC isn't connected. Start the agent with `" + startHint + "`." : "Ask something."}
            {statusDetail && <><br /><small>{statusDetail}</small></>}
          </p>
        )}
        {turns.map((t, i) => (
          <article key={i} className={`turn ${t.role} ${t.status ?? ""}`}>
            {t.reasoning && (
              <details open={t.status === "streaming" && !t.content}>
                <summary>Thinking</summary>
                <div className="reasoning">{t.reasoning}</div>
              </details>
            )}
            <div className="content">{t.content || (t.status === "waiting" || t.status === "streaming" ? "…" : "")}</div>
            {t.note && <div className="note">{t.note}</div>}
          </article>
        ))}
        <div ref={bottom} />
      </main>

      <footer>
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey}
          placeholder={status === "ready" ? "Message" : STATUS_TEXT[status]}
          rows={2}
        />
        {busy ? (
          <button onClick={() => void stop()}>Stop</button>
        ) : (
          <button onClick={() => void send()} disabled={!draft.trim() || status !== "ready"}>Send</button>
        )}
      </footer>
      <div className="extras">
        {enrolment.local && (
          <button className="quiet" onClick={() => setAdding(true)} disabled={status !== "ready"}>Add a device</button>
        )}
        <button className="quiet" onClick={() => void forget()}>Forget this device</button>
      </div>
      {adding && linkRef.current && <AddDevice link={linkRef.current} onClose={() => setAdding(false)} />}
    </div>
  );
}
