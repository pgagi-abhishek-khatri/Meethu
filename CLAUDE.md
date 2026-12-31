# Meethu Technical Reference for AI Assistants

## Response Style

Keep responses focused, brief, concise. Keep disclaimers and caveats short. Explanations are high-level unless depth is requested.

## Build Before Concluding

After major changes (and every so often on smaller ones), run `npm run build:renderer` and confirm it passes before concluding. The packaged/`npm start` app loads `src/dist`, so UI edits don't show until rebuilt; say in the reply that the build ran and that the app needs a restart.

## Read Before Editing

This file holds rules and traps only. Full behaviour, edge cases and reasons live in `docs/architecture/`. **Read the matching doc before changing that area, and update it (not this file) when behaviour changes.**

| Area | Doc |
| --- | --- |
| Helpers, native binaries, clipboard/paste, dock, autostart, calendars | [main-process.md](docs/architecture/main-process.md) |
| React components, hooks, editor | [renderer.md](docs/architecture/renderer.md) |
| whisper.cpp, Parakeet/Cohere, build scripts, audio flow, DB, settings, dictionary | [speech.md](docs/architecture/speech.md) |
| Who calls a language model, notes model path, model registry, keys | [models-and-apis.md](docs/architecture/models-and-apis.md) |
| OS settings URLs, debug mode, hotkeys (Windows/GNOME/Hyprland), per-OS notes, common issues | [platform.md](docs/architecture/platform.md) |
| Meeting detection, echo/duplicate pipeline | [meetings.md](docs/architecture/meetings.md) |
| Note templates/actions, note chat | [notes-and-tone.md](docs/architecture/notes-and-tone.md) |
| Live meeting copilot (`src/copilot`) | [copilot.md](docs/architecture/copilot.md) |
| i18n, assets, adding features, testing checklist, security | [development.md](docs/architecture/development.md) |

`OKF/manifest.yaml` is the canonical registry for architecture contracts, API schemas and precedence (specs in `OKF/documents/`, check with `npm run validate:okf`).

## Project

Electron 41 desktop dictation + meeting-copilot app. React 19, TypeScript, Tailwind v4, Vite, shadcn/ui, better-sqlite3, FFmpeg (ffmpeg-static). Speech: whisper.cpp, Parakeet/Cohere via sherpa-onnx, OpenAI and BYOK providers.

- **Node 24** (`.nvmrc`, same as CI). Never regenerate `package-lock.json` with another major (`nvm exec 24 npm install`).
- Scripts: `npm run dev`, `npm test`, `npm run test:copilot`, `npm run lint`, `npm run typecheck`, `npm run validate:okf`.
- Two windows, one React codebase (URL routing): dictation overlay (always on top) and Control Panel.
- Main process (`main.js`, `src/helpers/`) ↔ `preload.js` (context isolation) ↔ renderer (`src/`). ONNX inference runs only in a utility process (`onnxWorkerClient.js`).
- IPC handlers: `ipcHandlers.js`. Models: `src/models/modelRegistryData.json` (single source of truth; `meethu-mobile` keeps hand-updated copies of its catalog, endpoint rules, prompts).

## Rules

- **i18n required**: no hardcoded UI text. Add keys to `en` and every other file in `src/locales/`. Don't translate brands, technical terms, format names or the shared `fullPrompt`. Changing a default prompt means updating `CURRENT_DEFAULT_PROMPT_HASHES` (`src/config/retiredPrompts.js`). Copilot UI is plain English for now.
- **Assets**: always `import` (never literal `/assets/...`; packaged app is `file://`). Lossless WebP at 2x, rounded corners baked in, explicit `width`/`height`, `decoding="async"`, `draggable={false}`, decorative `alt=""` + `aria-hidden`.
- **Icons**: from `src/components/icons/` only; never `lucide-react` or a local Nucleo path (`nucleo-map.json` + `node scripts/sync-nucleo-icons.js`). Yowza fonts are licensed, never commit them.
- **New IPC channel**: `ipcHandlers.js` and `preload.js`. **New setting**: `useSettings.ts` and `SettingsPage.tsx`. **New manager**: `src/helpers/`, init in `main.js`.
- **New sidecar**: download script, `prebuild*` entries, manager, `detached` on Unix, `sidecarPidFile.write/clear`, `EXPECTED_BINARY_FRAGMENTS` in `sidecarReaper.js`, `sidecarRegistry.register`.
- TypeScript for new React components; follow `helpers/` patterns; clean up files and listeners; user-readable errors.

## Traps

**Platform**
- Dock state: only `showControlPanel()` / `hideControlPanelToTray()` report it; never derive from window `show`/`hide` events.
- Never change the Windows tray GUID. Unsigned Windows builds use `electron-builder.unsigned-win.json`. `afterPack.js` requires the key listener and `ow-onnxrt.dll`.
- Windows autostart state: read `executableWillLaunchAtLogin`, not `openAtLogin`, with identical `args` on read and write.
- Linux paste is compositor-specific and guards held modifiers and clipboard restore; read the clipboard bullets before touching `clipboard.js`.
- sherpa-onnx uses `-no-tts` archives (TTS builds are GPL).
- Release builds need `npm run download:whisper-cpp`.

**Data**
- Secrets are encrypted with `safeStorage` (`SECRET_KEYS`, `environment.js`); non-secrets go to `.env`. Loggers never write screenshots, window titles or page hosts.
- A calendar unlink is stored as `calendar_event_id = ""`, never NULL.
- Note bodies are Markdown; editor tables must stay GFM-representable.

**Meetings**
- Echo/duplicate policy lives in pure modules (`meetingEchoLeakDetector`, `meetingMicGate`, `meetingMicHoldback`, `meetingSegmentReducer`); tune there, not in `ipcHandlers.js`. `characterization:` tests pin known oddities: flip deliberately.

**Copilot**
- Tests never call OpenRouter. Some need Electron's SQLite (`ELECTRON_RUN_AS_NODE=1 npx electron --test …`). Keep paid runs minimal (offline cache, `--max-cost`).
- Unasked cards never open the window or search the web.
- Haiku needs `reasoning: { enabled: false }`; Sonnet/Opus refuse that and take effort `"minimal"`.
- Copilot data lives in its own `copilot.db`, never the notes DB.
