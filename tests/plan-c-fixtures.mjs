import { DESKTOP_MODEL } from "../dist/validation/deepseek-model.js";
export function responseFor(item, n, incomplete = false, reasoningChunks = 0) {
  const reasoning = { id: `reason-${n}`, type: "reasoning", status: "completed", summary: [], encrypted_content: null,
    content: [{ type: "reasoning_text", text: reasoningChunks ? "abcd".repeat(reasoningChunks) : `Synthetic reasoning ${n}, preserve for next request.` }] };
  const response = { id: `limit-response-${n}`, object: "response", status: incomplete ? "incomplete" : "completed", model: DESKTOP_MODEL.id,
    output: [reasoning, ...(Array.isArray(item) ? item : [item])], usage: { input_tokens: 50, output_tokens: 100, total_tokens: 150, output_tokens_details: { reasoning_tokens: 10 } } };
  const events = [{ type: "response.created", response: { ...response, output: [], status: "in_progress" } }];
  for (const [output_index, current] of response.output.entries()) {
    const textItem = ["message", "reasoning"].includes(current.type);
    events.push({ type: "response.output_item.added", output_index, item: textItem ? { ...current, content: [], status: "in_progress" } : current });
    if (textItem) {
      const part = current.content[0], prefix = current.type === "reasoning" ? "response.reasoning_text" : "response.output_text";
      events.push(
        { type: "response.content_part.added", item_id: current.id, output_index, content_index: 0, part: { ...part, text: "" } },
        ...Array.from({length: current.type === "reasoning" && reasoningChunks || 1}, () => ({
          type: prefix + ".delta", item_id: current.id, output_index, content_index: 0,
          delta: current.type === "reasoning" && reasoningChunks ? "abcd" : part.text
        })),
        { type: prefix + ".done", item_id: current.id, output_index, content_index: 0, text: part.text },
        { type: "response.content_part.done", item_id: current.id, output_index, content_index: 0, part },
      );
    }
    events.push({ type: "response.output_item.done", output_index, item: current });
  }
  events.push({ type: incomplete ? "response.incomplete" : "response.completed", response });
  return new Response(events.map((event, sequence_number) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } });
}
