import type { LocalTranscriptionProvider } from "../../types/electron";
import modelRegistryData from "../../models/modelRegistryData.json";
import { type TranscriptionContext } from "../../helpers/transcriptionRoute";

// Requires localStorage as well as window: the module-scope migrations below
// dereference the bare localStorage global, and test harnesses import this
// store with partial window stubs that don't define it.
export const isBrowser = typeof window !== "undefined" && typeof localStorage !== "undefined";

export const DEFAULT_CLOUD_TRANSCRIPTION_PROVIDER = "openai";

export const localLlmProviderIds = new Set(
  modelRegistryData.localProviders.map((provider) => provider.id)
);

function transcriptionProviderModels(
  providerId: string,
  context: TranscriptionContext
): Array<{ id: string; streaming?: boolean }> {
  const models =
    modelRegistryData.transcriptionProviders.find((provider) => provider.id === providerId)
      ?.models ?? [];
  return context === "meeting" ? models.filter((model) => model.streaming) : models;
}

export function defaultTranscriptionModel(
  providerId: string,
  context: TranscriptionContext
): string {
  return transcriptionProviderModels(providerId, context)[0]?.id ?? "whisper-1";
}

export function transcriptionModelBelongsToProvider(
  providerId: string,
  modelId: string,
  context: TranscriptionContext
): boolean {
  if (providerId === "custom") return Boolean(modelId);
  return transcriptionProviderModels(providerId, context).some((model) => model.id === modelId);
}

export function reasoningModelBelongsToProvider(providerId: string, modelId: string): boolean {
  if (!modelId) return false;
  // Custom and OpenRouter ids are free-form; any remembered id is valid.
  if (providerId === "custom" || providerId === "openrouter") return true;
  return (
    modelRegistryData.cloudProviders
      .find((provider) => provider.id === providerId)
      ?.models.some((model) => model.id === modelId) ?? false
  );
}

export function readString(key: string, fallback: string): string {
  if (!isBrowser) return fallback;
  return localStorage.getItem(key) ?? fallback;
}

// Literal rather than an import from ModelRegistry: ModelRegistry imports this
// store, so importing back would create a require cycle.
export const DEFAULT_COHERE_MODEL = "cohere-transcribe-03-2026";

export function readLocalProvider(key: string): LocalTranscriptionProvider {
  const stored = readString(key, "whisper");
  return stored === "nvidia" || stored === "cohere" ? stored : "whisper";
}

// Meeting/upload keys defaulted to "whisper" even when never stored, so a
// fresh Parakeet/Cohere install resolved uploads against Whisper `base`.
export function readScopedLocalProvider(scopeKey: string): LocalTranscriptionProvider {
  if (isBrowser && localStorage.getItem(scopeKey) === null) {
    return readLocalProvider("localTranscriptionProvider");
  }
  return readLocalProvider(scopeKey);
}

export function readBoolean(key: string, fallback: boolean): boolean {
  if (!isBrowser) return fallback;
  const stored = localStorage.getItem(key);
  if (stored === null) return fallback;
  if (fallback === true) return stored !== "false";
  return stored === "true";
}

export function readNumber(key: string, fallback: number): number {
  if (!isBrowser) return fallback;
  const parsed = parseInt(localStorage.getItem(key) ?? "", 10);
  return isNaN(parsed) ? fallback : parsed;
}

export function readStringArray(key: string, fallback: string[]): string[] {
  if (!isBrowser) return fallback;
  const stored = localStorage.getItem(key);
  if (stored === null) return fallback;
  try {
    const parsed = JSON.parse(stored);
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export type MicrophoneSelectionMode = "system" | "built-in" | "specific";

// `message` is main's translated reason, when it gave one.
export type HotkeyRegistrationResult = { success: boolean; message?: string };
