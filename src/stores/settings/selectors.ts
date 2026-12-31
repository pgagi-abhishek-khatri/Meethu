import type {
  LocalTranscriptionProvider,
  InferenceMode,
  SelfHostedType,
} from "../../types/electron";
import { inheritsFallbackEndpoint } from "../../helpers/reasoningRouting";
import {
  INFERENCE_SCOPES,
  type InferenceScope,
  type InferenceScopeDefinition,
  type InferenceScopeStoreKeys,
} from "../../config/inferenceScopes";
import { STREAMING_ONLY_PROVIDERS } from "../../helpers/transcriptionRoute";
import { type SettingsState } from "../settingsStore";
import { DEFAULT_CLOUD_TRANSCRIPTION_PROVIDER } from "./storage";

// --- Selectors (derived state, not stored) ---

// Route cleanup to Cloud on this, never on cleanupCloudMode alone: picking a local
// model or the notes onboarding mode toggle sets cleanupMode and leaves that field stale.
export const selectIsCloudCleanupMode = (state: SettingsState) =>
  state.isSignedIn && state.cleanupMode === "meethu" && state.cleanupCloudMode === "meethu";

export const selectEffectiveCleanupProvider = (state: SettingsState) =>
  selectIsCloudCleanupMode(state) ? "meethu" : state.cleanupProvider;

export const selectIsCloudChatAgentMode = (state: SettingsState) =>
  state.isSignedIn && state.chatAgentMode === "meethu" && state.chatAgentCloudMode === "meethu";

export const selectIsCloudDictationAgentMode = (state: SettingsState) =>
  state.isSignedIn &&
  state.dictationAgentMode === "meethu" &&
  state.dictationAgentCloudMode === "meethu";

export const selectIsCloudTranslationMode = (state: SettingsState) =>
  state.isSignedIn && state.translationMode === "meethu" && state.translationCloudMode === "meethu";

export const selectIsCloudNoteFormattingMode = (state: SettingsState) => {
  const cfg = selectResolvedNoteFormatting(state);
  return state.isSignedIn && cfg.mode === "meethu" && cfg.cloudMode === "meethu";
};

export interface ResolvedMeetingTranscription {
  useLocalWhisper: boolean;
  whisperModel: string;
  localTranscriptionProvider: LocalTranscriptionProvider;
  parakeetModel: string;
  cohereModel: string;
  cloudTranscriptionProvider: string;
  cloudTranscriptionModel: string;
  cloudTranscriptionBaseUrl: string;
  cloudTranscriptionMode: string;
  transcriptionMode: InferenceMode;
  remoteTranscriptionType: SelfHostedType;
  remoteTranscriptionUrl: string;
}

export const selectResolvedMeetingTranscription = (
  state: SettingsState
): ResolvedMeetingTranscription => ({
  useLocalWhisper: state.meetingUseLocalWhisper,
  whisperModel: state.meetingWhisperModel || state.whisperModel,
  localTranscriptionProvider: state.meetingLocalTranscriptionProvider,
  parakeetModel: state.meetingParakeetModel || state.parakeetModel,
  cohereModel: state.meetingCohereModel || state.cohereModel,
  cloudTranscriptionProvider:
    state.meetingCloudTranscriptionProvider || state.cloudTranscriptionProvider,
  cloudTranscriptionModel: state.meetingCloudTranscriptionModel || state.cloudTranscriptionModel,
  cloudTranscriptionBaseUrl:
    state.meetingCloudTranscriptionBaseUrl || state.cloudTranscriptionBaseUrl || "",
  cloudTranscriptionMode: state.meetingCloudTranscriptionMode || state.cloudTranscriptionMode,
  transcriptionMode: state.meetingTranscriptionMode,
  remoteTranscriptionType: state.meetingRemoteTranscriptionType,
  remoteTranscriptionUrl: state.meetingRemoteTranscriptionUrl || state.remoteTranscriptionUrl,
});

export interface ResolvedUploadTranscription {
  useLocalWhisper: boolean;
  whisperModel: string;
  localTranscriptionProvider: LocalTranscriptionProvider;
  parakeetModel: string;
  cohereModel: string;
  cloudTranscriptionProvider: string;
  cloudTranscriptionModel: string;
  cloudTranscriptionBaseUrl: string;
  cloudTranscriptionMode: string;
  transcriptionMode: InferenceMode;
  remoteTranscriptionUrl: string;
  remoteTranscriptionModel: string;
}

// Audio upload is batch (not streaming), so unset values fall back to the base
// dictation settings — matching the behavior before upload had its own context.
// A realtime-only dictation provider is the exception: it has no batch route, so
// inheriting it would fail every upload closed. Uploads take the default provider
// instead, and the dictation model stays behind with the provider it belongs to.
// The self-hosted server is the exception the other way: it never inherits, so
// uploads go only to the server the Upload tab shows (#2049).
// migrateUploadSelfHosted() seeds it once for profiles from before the tab had its own.
export const selectResolvedUploadTranscription = (
  state: SettingsState
): ResolvedUploadTranscription => {
  const inheritsDictationProvider = !STREAMING_ONLY_PROVIDERS.has(state.cloudTranscriptionProvider);
  return {
    useLocalWhisper: state.uploadUseLocalWhisper,
    whisperModel: state.uploadWhisperModel || state.whisperModel,
    localTranscriptionProvider: state.uploadLocalTranscriptionProvider,
    parakeetModel: state.uploadParakeetModel || state.parakeetModel,
    cohereModel: state.uploadCohereModel || state.cohereModel,
    cloudTranscriptionProvider:
      state.uploadCloudTranscriptionProvider ||
      (inheritsDictationProvider
        ? state.cloudTranscriptionProvider
        : DEFAULT_CLOUD_TRANSCRIPTION_PROVIDER),
    cloudTranscriptionModel:
      state.uploadCloudTranscriptionModel ||
      (inheritsDictationProvider ? state.cloudTranscriptionModel : ""),
    cloudTranscriptionBaseUrl:
      state.uploadCloudTranscriptionBaseUrl || state.cloudTranscriptionBaseUrl || "",
    cloudTranscriptionMode: state.uploadCloudTranscriptionMode || state.cloudTranscriptionMode,
    transcriptionMode: state.uploadTranscriptionMode,
    remoteTranscriptionUrl: state.uploadRemoteTranscriptionUrl,
    remoteTranscriptionModel: state.uploadRemoteTranscriptionModel,
  };
};

export interface ResolvedNoteFormatting {
  provider: string;
  model: string;
  mode: InferenceMode;
  cloudMode: string;
  cloudBaseUrl: string;
  remoteUrl: string;
  customApiKey: string;
}

export const selectResolvedNoteFormatting = (state: SettingsState): ResolvedNoteFormatting => {
  const cfg = selectResolvedLLMConfig(state, "noteFormatting");
  const cleanup = selectResolvedLLMConfig(state, "dictationCleanup");
  // The endpoint falls back to dictation cleanup, so the key that opens it must too,
  // or an inherited endpoint gets called with no credential.
  const borrowsEndpoint = inheritsFallbackEndpoint(
    {
      mode: cfg.mode,
      cloudBaseUrl: state.noteFormattingCloudBaseUrl,
      remoteUrl: state.noteFormattingRemoteUrl,
    },
    cleanup.mode
  );
  return {
    provider: cfg.provider,
    model: cfg.model,
    mode: cfg.mode,
    cloudMode: cfg.cloudMode || "",
    cloudBaseUrl: cfg.cloudBaseUrl || "",
    remoteUrl: cfg.remoteUrl || "",
    customApiKey: cfg.customApiKey || (borrowsEndpoint ? cleanup.customApiKey || "" : ""),
  };
};

export interface ResolvedLLMConfig {
  scope: InferenceScope;
  mode: InferenceMode;
  provider: string;
  model: string;
  cloudMode?: string;
  cloudBaseUrl?: string;
  remoteUrl?: string;
  customApiKey?: string;
  disableThinking: boolean;
  reasoningEffort?: string;
}

export const selectResolvedLLMConfig = (
  state: SettingsState,
  scope: InferenceScope
): ResolvedLLMConfig => {
  const def: InferenceScopeDefinition = INFERENCE_SCOPES[scope];
  const fallback = def.fallbackScope
    ? selectResolvedLLMConfig(state, def.fallbackScope as InferenceScope)
    : undefined;

  const read = (field: keyof InferenceScopeStoreKeys): string | undefined => {
    const key = def.storeKeys[field];
    if (!key) return undefined;
    return (state[key] as string | undefined) || undefined;
  };

  const disableThinkingKey = def.storeKeys.disableThinking;
  const disableThinking = disableThinkingKey ? (state[disableThinkingKey] as boolean) : true;

  const localConfig: ResolvedLLMConfig = {
    scope,
    mode: state[def.storeKeys.mode] as InferenceMode,
    provider: read("provider") || fallback?.provider || "",
    model: read("model") || fallback?.model || "",
    cloudMode: read("cloudMode") || fallback?.cloudMode,
    cloudBaseUrl: read("cloudBaseUrl") || fallback?.cloudBaseUrl,
    remoteUrl: read("remoteUrl") || fallback?.remoteUrl,
    // Not inherited here: the settings editor renders this field, and a borrowed key
    // in it would be committed to this scope's storage by an idle edit. Inheritance
    // belongs on the request path — see selectResolvedNoteFormatting.
    customApiKey: read("customApiKey"),
    disableThinking,
    reasoningEffort: read("reasoningEffort"),
  };
  return localConfig;
};
