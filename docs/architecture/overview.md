# Project overview

Meethu is an Electron desktop app for live meetings: it records mic and system audio, transcribes them, shows copilot help cards while the meeting runs, and keeps notes. It started as a fork of OpenWhispr, a dictation app.

- **Windows:** the always-on-top overlay, the control panel and the copilot window share one React codebase with URL routing.
- **Processes:** the main process (`main.js`, `src/helpers/`) talks to the renderer (`src/`) through `preload.js` with context isolation. ONNX inference runs only in a utility process (`src/helpers/onnxWorkerClient.js`).
- **Meeting audio:** capture, echo handling, then streaming speech-to-text ([meetings.md](meetings.md), [speech.md](speech.md)).
- **Copilot:** `src/copilot` decides when to help, searches project files and writes cards ([copilot.md](copilot.md)).
- **Data:** notes and meetings in better-sqlite3; the copilot keeps its own `copilot.db`.

Rules, traps and the list of topic documents are in [`CLAUDE.md`](../../CLAUDE.md).
