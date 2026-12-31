import enPrompts from "./en/prompts.json";

export interface PromptBundle {
  cleanupPrompt: string;
  fullPrompt: string;
  dictionarySuffix: string;
  screenContextSuffix: string;
  translatePrompt: string;
}

export const en: PromptBundle = enPrompts;
