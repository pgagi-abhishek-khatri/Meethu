import { completeNote } from "../services/noteModel";
import { sanitizeGeneratedTitle } from "./sanitizeGeneratedTitle";

const TITLE_SYSTEM_PROMPT =
  "Generate a concise 3-8 word title for these notes. Return ONLY the title text, nothing else — no quotes, no prefix, no explanation.";

export async function generateNoteTitle(text: string): Promise<string> {
  try {
    return sanitizeGeneratedTitle(
      await completeNote({
        job: "title",
        system: TITLE_SYSTEM_PROMPT,
        text: text.slice(0, 2000),
        maxTokens: 200,
      })
    );
  } catch {
    return "";
  }
}
