// What a user turn may carry for a backend: images, audio and PDFs only go to one that reads them.

import { LLMError } from "../shared/errors";
import { fileModality, type ChatMessage, type Modality } from "../shared/protocol";
import type { Backend } from "./backend";

const MODALITY_NAMES: Record<Modality, string> = { text: "text", image: "images", audio: "audio", pdf: "PDFs" };

export function checkInputs(backend: Pick<Backend, "acceptsImages" | "inputs" | "describe">, input: ChatMessage[]) {
  if (input.some((m) => m.images?.length) && !backend.acceptsImages()) {
    throw new LLMError("NotSupportedError", `${backend.describe().name} does not accept images`);
  }
  const takes = backend.inputs();
  for (const f of input.flatMap((m) => m.files ?? [])) {
    const need = fileModality(f);
    if (!takes.includes(need)) throw new LLMError("NotSupportedError", `${backend.describe().name} does not accept ${MODALITY_NAMES[need]}`);
  }
}
