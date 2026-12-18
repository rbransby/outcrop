/**
 * M0's basalt checks, run against a loaded model:
 *  1. replies stream, with thinking (`reasoning_content`) separate from the answer;
 *  2. a second turn with the same `session_id` reuses the first turn's cache (`cached_tokens`);
 *  3. aborting the HTTP request stops generation, so the next request isn't stuck behind it.
 */
import { randomId, type ChatMessage, type Usage } from "@outcrop/protocol";
import { health, streamChat, type BasaltTarget, type ChatParams } from "./basalt.ts";

interface Timed {
  ttftMs: number;
  totalMs: number;
  reasoning: string;
  content: string;
  usage?: Usage;
  finish?: string;
  aborted: boolean;
}

async function timed(target: BasaltTarget, params: ChatParams, abortAfterDeltas?: number): Promise<Timed> {
  const ctl = new AbortController();
  const start = performance.now();
  const out: Timed = { ttftMs: NaN, totalMs: NaN, reasoning: "", content: "", aborted: false };
  let deltas = 0;
  try {
    for await (const c of streamChat(target, { ...params, signal: ctl.signal })) {
      if (c.kind === "delta") {
        if (Number.isNaN(out.ttftMs)) out.ttftMs = performance.now() - start;
        out.reasoning += c.reasoning ?? "";
        out.content += c.content ?? "";
        if (abortAfterDeltas !== undefined && ++deltas >= abortAfterDeltas) {
          out.aborted = true;
          ctl.abort();
        }
      } else if (c.kind === "finish") out.finish = c.reason;
      else out.usage = c.usage;
    }
  } catch (e) {
    if (!out.aborted) throw e;
  }
  out.totalMs = performance.now() - start;
  return out;
}

const s = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
const rate = (t: Timed) =>
  t.usage ? `${(t.usage.completionTokens / ((t.totalMs - t.ttftMs) / 1000)).toFixed(1)} tok/s` : "no usage reported";

function report(name: string, ok: boolean, detail: string): boolean {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${detail}`);
  return ok;
}

export async function checkBasalt(target: BasaltTarget): Promise<boolean> {
  const h = await health(target.url);
  if (!h.ok || !h.loaded) {
    console.log(`basalt at ${target.url} isn't ready: ${JSON.stringify(h.raw)}`);
    return false;
  }
  console.log(`basalt at ${target.url} is loaded; model "${target.model}"\n`);
  let ok = true;

  // A short reply to warm up and to give a baseline for the cancel check.
  const ready: ChatParams = { messages: [{ role: "user", content: "Reply with the word ready." }], reasoningEffort: "none", maxTokens: 8 };
  const baseline = await timed(target, ready);
  ok = report("baseline", baseline.content.length > 0, `first token ${s(baseline.ttftMs)}, "${baseline.content.trim()}"`) && ok;

  // 1. Thinking and answer stream separately.
  const think = await timed(target, {
    messages: [{ role: "user", content: "In one sentence, why is the sky blue?" }],
    reasoningEffort: "low",
    maxTokens: 1024,
  });
  ok = report(
    "streaming",
    think.content.length > 0,
    `first token ${s(think.ttftMs)}, ${think.reasoning.length} chars of thinking, ${think.content.length} chars of answer, `
      + `${rate(think)}, finish "${think.finish}"`,
  ) && ok;
  if (think.reasoning.length === 0) console.log("      (no thinking came back at reasoning_effort \"low\"; check the model's settings)");

  // 2. The same session_id reuses the cache on the next turn.
  const sessionId = `check-${randomId()}`;
  const facts = Array.from({ length: 150 }, (_, i) => `Fact ${i + 1}: the number ${i + 1} squared is ${(i + 1) ** 2}.`).join("\n");
  const turn1: ChatMessage[] = [
    { role: "system", content: `You are a terse assistant. Reference material:\n${facts}` },
    { role: "user", content: "Reply with OK." },
  ];
  const t1 = await timed(target, { messages: turn1, sessionId, reasoningEffort: "none", maxTokens: 8 });
  const turn2: ChatMessage[] = [...turn1, { role: "assistant", content: t1.content }, { role: "user", content: "Reply with OK again." }];
  const t2 = await timed(target, { messages: turn2, sessionId, reasoningEffort: "none", maxTokens: 8 });
  const cached = t2.usage?.cachedTokens ?? 0;
  const p1 = t1.usage?.promptTokens ?? 0;
  ok = report(
    "session cache",
    cached >= p1 * 0.9 && p1 > 0,
    `turn 1 read ${p1} prompt tokens in ${s(t1.ttftMs)}; turn 2 had ${cached} of ${t2.usage?.promptTokens ?? "?"} cached and `
      + `answered in ${s(t2.ttftMs)}`,
  ) && ok;

  // 3. Aborting the request stops the engine.
  const long = await timed(
    target,
    { messages: [{ role: "user", content: "Count from 1 to 400, one number per line, nothing else." }], reasoningEffort: "none", maxTokens: 3000 },
    20,
  );
  const after = await timed(target, ready);
  ok = report(
    "cancel on disconnect",
    long.aborted && after.ttftMs < baseline.ttftMs + 1500,
    `aborted a long reply after ${s(long.totalMs)}; the next request's first token came in ${s(after.ttftMs)} `
      + `(baseline ${s(baseline.ttftMs)})`,
  ) && ok;

  console.log(ok ? "\nAll basalt checks passed." : "\nSome basalt checks failed.");
  return ok;
}
