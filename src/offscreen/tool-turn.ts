// A tool's answer as a history turn. Extension chats (playground, workflow) may send images with
// a result (get_page_image); web pages can't (parsePageRequest rejects them without `ui`).

import type { ChatMessage, ImageInput, ToolCall } from "../shared/protocol";

/** What the page sent back for one tool call. */
export interface ToolAnswer {
  text: string;
  images?: ImageInput[];
}

/**
 * The history turn for a tool's answer. Images go with it when the backend takes images; otherwise
 * they are dropped with a note, so the model doesn't think it saw them.
 */
export function toolTurn(call: ToolCall, answer: ToolAnswer, acceptsImages: boolean): ChatMessage {
  const base: ChatMessage = { role: "tool", toolCallId: call.id, name: call.name, content: answer.text };
  if (!answer.images?.length) return base;
  if (acceptsImages) return { ...base, images: answer.images };
  const what = answer.images.length === 1 ? "The image was" : "The images were";
  return { ...base, content: `${answer.text}\n(${what} not shown: this model doesn't take images.)` };
}
