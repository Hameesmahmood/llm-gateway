import { describe, expect, it } from "vitest";
import { formatEvent, SseParser } from "../src/sse.ts";

describe("the event-stream parser", () => {
  it("joins an event split across reads", () => {
    const parser = new SseParser();
    const raw = formatEvent("content_block_delta", { delta: { text: "hello" } });
    expect(parser.push(raw.slice(0, 17))).toEqual([]);
    expect(parser.push(raw.slice(17, 30))).toEqual([]);
    expect(parser.push(raw.slice(30))).toEqual([{ event: "content_block_delta", data: '{"delta":{"text":"hello"}}' }]);
  });

  it("splits two events that arrive in one read", () => {
    const parser = new SseParser();
    const events = parser.push(formatEvent("message_start", { a: 1 }) + formatEvent("message_stop", { b: 2 }));
    expect(events.map((e) => e.event)).toEqual(["message_start", "message_stop"]);
  });

  it("handles CRLF line endings", () => {
    expect(new SseParser().push("event: ping\r\ndata: {}\r\n\r\n")).toEqual([{ event: "ping", data: "{}" }]);
  });
});
