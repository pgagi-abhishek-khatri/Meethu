# OpenWhispr leftovers: what Meethu does not need

Audit of 2026-12-20. Meethu is the meeting copilot: Home, Meetings, Projects, Calendar, the copilot
window, and Settings (Profile, Preferences, Hotkeys, Copilot, Privacy, System). Everything below came
from OpenWhispr, the dictation app this was forked from.

Evidence was gathered with:

- `DICTATION_ENABLED = false` in `src/helpers/windowManager.js`
- the current nav and settings tabs
- a reachability scan from the app's entry points
- a scan of `preload.js` for bridge methods no renderer code calls

## Done (this pass)

- [x] Local semantic search (Qdrant + all-MiniLM-L6-v2) is removed. That covers the startup and build
  downloads, the sidecar, the ONNX text session, the IPC, the bridge, and the tests. The SQLite
  journal triggers and tables are dropped at launch. Notes search now uses keyword search (FTS5),
  which it already did whenever Qdrant was idle. The copilot keeps its own OpenRouter-embedding RAG.
  The `@qdrant/js-client-rest` dependency is removed too.
- [x] URL audio import (yt-dlp) is removed. No UI called it. A sweep for `ow-diarize-*` temp files
  still runs at boot.
- [x] `src/copilot/**/*` is added to the packaged files in `electron-builder.json`. Before this,
  release builds shipped without the copilot's main-process code. `require("../copilot/main")`
  failed inside a try/catch, so the copilot was silently missing.

## 1. Dictation, voice assistant, translation (switched off, still booting)

Dictation is turned off by a flag, but its whole stack still loads at startup.

- [ ] Hotkey slots `dictation`, `voiceAgent` and `translation` still register at boot with no-op
  callbacks. On Linux and Windows the app grabs Ctrl+Super, and on macOS the Globe/Fn key, while
  doing nothing. On GNOME it also writes a custom shortcut into GNOME Settings.
  See `hotkeyManager.initializeHotkey` and `windowManager.createHotkeyCallback`.
- [ ] macOS boot starts the Globe listener and nags for Accessibility permission. That permission
  is needed only for paste. See `startMacAccessibilityFeatures` in `main.js`.
- [ ] Tray menu items "Start listening", "Ask assistant" and "Show dictation panel" (`tray.js`).
  Also check `menuManager.js`.
- [ ] Hidden main window (`App.jsx`, 851 lines) plus the agent pill window.
- [ ] Main process modules:
  - `clipboard.js` (2.5k lines)
  - `selectionManager.js`, `textEditMonitor.js`, `globeKeyManager.js`
  - `dictationRouting.js`, `dictationStreamingRouting.js`, `dictationAgentInference.js`
  - `voicePillPresentation.js`, `dictationLifecycle.js`
  - `mediaPlayer.js` (pauses media while dictating)
  - `ensureYdotool.js` (runs at boot)
  - `toneAppCategories.js`, `permissionGuideManager.js`
  - most of the ~13.4k-line `ipcHandlers.js`
- [ ] Renderer:
  - `useAudioRecording.js`
  - `src/helpers/audioManager.js` (6.6k lines, the dictation pipeline)
  - `AssistantPanel`, `AgentDictationPillOverlay`, `PermissionGuideOverlay`
  - snippets, dictionary auto-learn, Tone & Style
- [ ] Native helpers compiled on every `npm start` / `npm run dev`:
  - `compile:globe`, `compile:fast-paste`, `compile:winpaste`, `compile:linux-paste`
  - `compile:text-monitor`, `compile:media-remote`, `compile:mediaremote-adapter`
  - `compile:window-bounds`
  - also `download:nircmd`, `download:windows-fast-paste`
  - and their `resources/*.c|*.swift` sources and CI workflows

  Keep `compile:winkeys` and `compile:linuxkeys`: the meeting hotkey uses them for key combos
  `globalShortcut` can't grab. Also keep `compile:mic-listener`, `compile:calendar-listener`,
  `compile:audio-tap` and `compile:linux-system-audio`.
- [ ] `afterPack.js` fails Windows packages without `windows-key-listener`. Revisit this when the
  dictation code is removed.

Removed 2026-12-27: the dictation window code in `windowManager.js`, its IPC, and
`selectionManager`, `textEditMonitor`, the paste code in `clipboard.js` and auto-learn. The native
helper sources and build scripts, the renderer dictation pipeline and `hotkeyManager`'s dictation
slot are still there.

## 2. Onboarding (still the dictation flow)

- [ ] `src/components/onboarding/flow.ts` still walks new users through:
  - dictation hotkey and dictation demo
  - assistant hotkey and assistant demo
  - activation mode
  - BYOK and local *dictation* setup

  A guest gets auth, permissions, dictation hotkey and setup choice. This needs a new Meethu
  onboarding, for example: OpenRouter key → meeting STT → mic and screen permission → calendar.
  That is a product decision.

## 3. Local LLM (llama.cpp): no UI reaches it

- [ ] The local model picker and reasoning selector were removed. Only onboarding's
  `local-assistant` step still leads here.
- [ ] Modules:
  - `llamaServer.js`, `llamaCppInstaller.js`, `llamaVulkanManager.js`, `llamaContextPolicy.js`
  - `ggufMetadata.js`, `modelManagerBridge.js`, `localReasoningBridge.js`
  - `gpuPackMigrationNotice`
  - the `local` inference provider
- [ ] Every `prebuild*` / `prepack` / `predist` downloads `llama-server`, which then ships in
  packages.

## 4. AI chat / agent (broken by default)

- [ ] The note chat (`EmbeddedChat` in `NoteEditor`) defaults to `chatAgentMode: "meethu"`, which is
  Meethu Cloud at the placeholder host, and no settings are left to change it. So it can't answer.
  Either point it at the copilot's OpenRouter key, or remove it.
- [ ] `ChatView` and `CommandSearch` are already commented out of `ControlPanel`.
- [ ] Modules:
  - `ReasoningService.ts`
  - 8 inference providers
  - `src/services/tools/*`
  - agent conversations
  - the screen-context voice path (the copilot keeps `screenContextCapture.js`)

## 5. Connectors backend

- [x] Removed 2026-12-27. `gitLocalAdapter.js` moved to `src/copilot/rag/`.

## 6. Enterprise providers (UI removed)

- [ ] Bedrock, Azure and Vertex: `enterpriseIdentityManager.js`, `enterpriseProviderErrors.js`,
  `providerConnectionTest.js`.
- [ ] Dependencies: `@ai-sdk/amazon-bedrock`, `@aws-sdk/client-bedrock`,
  `@aws-sdk/credential-providers`, `@ai-sdk/azure`, `@ai-sdk/google-vertex`.

## 7. Meethu Cloud = OpenWhispr's backend (placeholder host, nothing works)

- [ ] Auth: `better-auth`, the Profile sign-in, `tokenStore` and account scope.
- [ ] Sync: `SyncService` and the 15 cloud services (notes, folders, spaces, teams, workspaces,
  invitations, sharing, analytics, dictionary, snippets, conversations, transcriptions).
- [ ] Workspace policy, billing and usage limits.
- [ ] The "Meethu" (cloud) mode in meeting transcription, and cloud reasoning.
- [ ] Decide: build a backend, or strip accounts and sync entirely.

## 8. Local speech-to-text for meetings (still reachable: decide)

- [ ] Copilot settings → Meeting transcription → "Local" mode uses:
  - whisper.cpp, with CUDA and Vulkan packs (`gpuBinaryManager`, `whisperCudaManager`,
    `whisperVulkanManager`)
  - Parakeet and Cohere through sherpa-onnx
  - the VAD model (`download:whisper-vad-model`)

  The copilot also uses a selected local model for voice input before falling back to OpenRouter.
- [ ] Keep it if offline meeting transcription matters. Otherwise drop it and the `sherpa-onnx` and
  `whisper-cpp` downloads go too. Diarization also uses sherpa-onnx, so the diarize binary stays
  either way.

## 9. Small dead bits

- [ ] `download:brand-fonts` fetches OpenWhispr's licensed Yowza font from a private repo. It runs
  on every `npm run dev`, never succeeds, and falls back to Noto Sans. Remove
  `scripts/download-brand-fonts.js`, `src/brandFonts.ts`, the Yowza CSS vars and the
  `BRAND_FONTS_REQUIRED` setting in the release workflows.
- [ ] Bridge methods with no renderer caller (67 left). The main groups are:
  - GPU pickers: `listGpus`, `setGpuDeviceIndex`, `detectGpu`
  - whisper and parakeet server controls
  - llama and Vulkan: `llamaCpp*`, `*LlamaVulkan*`
  - enterprise: `testEnterpriseConnection`, `listBedrockModels`
  - `connector*`
  - Google Calendar: `gcal*` (old)
  - diarization model download UI: `downloadDiarizationModels` and related
  - `toggleMediaPlayback`, `openWhisperModelsFolder`, `getWhisperVadConfig`

  To regenerate the list, grep every `preload.js` method name across `src/`, excluding
  `src/types/electron.ts`.
- [ ] Orphan files (nothing imports them):
  - `src/components/copilot/CopilotPage.tsx`, `src/components/copilot/SettingsView.tsx`
  - `src/components/ui/PermissionsSection.tsx`, `src/copilot/rag/gitAllowedFiles.js`
  - `src/utils/calendarAttendees.ts`, `src/utils/noteEventPicker.ts`
- [ ] In settings: `SECTION_ALIASES` in `SettingsModal.tsx` is kept for old deep links.
- [ ] In `DictionaryView`, Insights and Chat views: commented-out blocks in `ControlPanel.tsx`.

## Not OpenWhispr, but release blockers

- [x] `electron-builder.json` no longer names another company. The owner still supplies an Apple
  certificate and Azure Trusted Signing values (`CHANGE-ME`), then sets `WINDOWS_SIGNING=true`.
- [ ] The Orukeet backend is `orukeet.gizmovoice.ai`.
- [x] `typescript` and `js-yaml` are declared dependencies and ship in the installer.

## Keep: the copilot and meetings depend on these

- Meeting audio:
  - `audioTapManager`, `linuxPortalAudioManager`, `windowsLoopbackAudioManager`
  - the system-audio helpers
  - `meetingAecManager` and its AEC helper
  - the echo, mic-gate and holdback modules
  - BYOK streaming STT clients (Soniox, Deepgram, AssemblyAI, OpenAI realtime, Corti, Tinfoil, Gemini)
- Diarization: sherpa-onnx, `diarization-models`, and the ONNX worker for speaker embeddings.
- Meeting detection (process, mic and calendar reminders) and the calendars (Google, Microsoft,
  Apple).
- Hotkeys: `hotkeyManager` with the GNOME, KDE and Hyprland managers, and the Windows and Linux key
  listeners.
- Notes DB (`database.js`) and the meeting notes UI, ffmpeg, the updater, the tray (meeting and
  panel items), and `screenContextCapture.js`.
