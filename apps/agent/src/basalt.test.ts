import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SseParser, chunksOf } from "./basalt.ts";

describe("SseParser", () => {
  it("joins events split across arbitrary chunk boundaries", () => {
    const stream = 'data: {"a":1}\n\n: keep-alive\n\ndata: {"b":2}\r\n\r\ndata: [DONE]\n\n';
    for (let cut = 1; cut < stream.length; cut++) {
      const p = new SseParser();
      const got = [...p.push(stream.slice(0, cut)), ...p.push(stream.slice(cut))];
      assert.deepEqual(got, ['{"a":1}', '{"b":2}', "[DONE]"], `cut at ${cut}`);
    }
  });
});

describe("chunksOf", () => {
  it("reads thinking, text, the finish reason and usage", () => {
    assert.deepEqual(chunksOf('{"choices":[{"delta":{"reasoning_content":"hm"}}]}'), [{ kind: "delta", reasoning: "hm" }]);
    assert.deepEqual(chunksOf('{"choices":[{"delta":{"content":"Hi"},"finish_reason":null}]}'), [{ kind: "delta", content: "Hi" }]);
    assert.deepEqual(chunksOf('{"choices":[{"delta":{},"finish_reason":"stop"}]}'), [{ kind: "finish", reason: "stop" }]);
    assert.deepEqual(
      chunksOf('{"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3,"prompt_tokens_details":{"cached_tokens":8}}}'),
      [{ kind: "usage", usage: { promptTokens: 10, completionTokens: 3, cachedTokens: 8 } }],
    );
  });
  it("raises a streamed error", () => {
    assert.throws(() => chunksOf('{"error":{"message":"context too long"}}'), /context too long/);
  });
});
