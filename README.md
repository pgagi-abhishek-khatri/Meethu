# Meethu

Meeting transcription, notes and a **live meeting copilot** for the desktop (macOS, Windows, Linux).

- **Live Meeting Copilot** (`src/copilot`, `src/components/copilot`): listens to a meeting recording and shows short, speakable help cards in its own always-on-top window, with a skipped-moments list, high-effort reruns, a learned behaviour guide and project-file search (RAG). Design docs are in [`docs/copilot/`](docs/copilot/).
- **Meeting recording**: mic and system-audio capture, live transcription (Soniox realtime and other streaming providers), optional echo cancellation, speaker labels, notes and calendar linking.

## Run it

Node 24 (see `.nvmrc`).

```bash
npm ci
npm run dev
npm run test:copilot
npm run typecheck
```

The copilot needs an OpenRouter API key (Settings → Copilot). See [`docs/copilot/DEV_HARNESS.md`](docs/copilot/DEV_HARNESS.md) for the test harness and [`CLAUDE.md`](CLAUDE.md) for the architecture reference.

## License and origin

MIT. See [LICENSE](LICENSE). Meethu is built from [OpenWhispr](https://github.com/OpenWhispr/openwhispr), also MIT, and keeps its copyright notice.

Installers carry `THIRD_PARTY_NOTICES.txt` in their resources folder, listing the bundled libraries, programs and models. The bundled FFmpeg is GPL-3.0.
