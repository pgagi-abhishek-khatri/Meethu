# Models and provider APIs

## Who calls a language model

| Caller                                                 | Path                                                                                       | Model                        |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------ | ---------------------------- |
| Meeting cards, recap, help, lookups                    | `src/copilot/main` (see [copilot.md](copilot.md))                                          | copilot settings             |
| Chat inside a note, note summaries and actions, titles | `src/services/noteModel.ts` → `window.copilot.noteModel` → `src/copilot/main/noteModel.js` | the copilot's everyday model |

There is no other language-model path: the app runs no model server of its own (llama.cpp was removed in 2026-12).

## Providers

Every copilot request goes through `callModel(connection, path, body)` (`src/copilot/core/callModel.js`). A connection is OpenRouter (the default) or one OpenAI-compatible address of the user's own (Ollama and LM Studio presets). OpenRouter gets each body as the caller wrote it. For the user's server (`compat`), `provider`, `reasoning`, `usage`, `max_tool_calls`, `dimensions`, `response_format` and `openrouter:` tools are removed, and a server without a key gets no `Authorization` header. (The Anthropic key path, `main/anthropicCall.js`, uses its own SDK.)

`config/connections.js` picks the provider per job. A job set to the user's server never falls back to OpenRouter, and the other way round; a job with no usable provider fails with `no_key`.

| Job (setting) | Used for                                  | What a change means                                                                                                      |
| ------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `answerVia`   | cards, lookup plan, summaries, notes chat | No web search, no Anthropic key, no query writer, no thinking switch or privacy routing.                                 |
| `embedVia`    | project file search                       | Files must be read again (below). Vectors are cut or zero-padded to 768.                                                 |
| `filesVia`    | PDFs, images, audio, video, voice input   | The model must accept those content parts; many local servers take pictures only.                                        |
| `decideVia`   | when to show a card                       | `custom`: a chat model asked for JSON (`core/decision/chatDecider.js`). `off`: cards only when asked; no screen reading. |

| Capability                       | OpenRouter | Own server |
| -------------------------------- | ---------- | ---------- |
| Web search                       | yes        | no         |
| Decision API (`/systemone`)      | yes        | no         |
| Thinking switch, privacy routing | yes        | no         |

**Nothing on the user's own server is tested by us** (no real Ollama, LM Studio or other server has been run), and the settings page says so. In particular the thresholds in `core/decision/config.js` were measured with `pplx-decider`, and the search cosine floors (`rag/config.js`) with `gemini-embedding-2`; other models score differently. The Test button (`main/testConnection.js`) sends one small request per job on the own server.

**Embeddings are stored with their model** (`copilot_chunks.model`; NULL = `google/gemini-embedding-2`). Vector search and the vector cache see only the current model's rows. Other files are still found by keywords; reading them again re-embeds them, and the settings page counts them.

## Notes path

- The main process holds the OpenRouter key, picks the model, caps the reply (25,000 tokens) and adds the privacy routing (`data_collection: "deny"`, price cap). The window sends messages and tool definitions only; a model, address or routing it sends is ignored. The key never reaches a window.
- `noteModel.ts` uses the AI SDK with a `fetch` that goes through `copilot:note-model`; the reply comes back as `copilot:note-model-part` messages, so streaming, tool calls and error parsing are the SDK's own.
- Tools run in the window (`src/services/tools`). A chat turn takes at most 20 steps.
- Stop, leaving the note or cancelling a summary aborts the request at the provider. 90 seconds without any data counts as a timeout.
- A reply cut short with no text is asked for once more with 25,000 tokens (thinking can use up the first allowance). A summary _rewrite_ that is still cut short is refused, because saving it would lose text.
- Errors are the shared codes of `src/helpers/providerHttpErrors.js`, translated under `providerErrors.*`.
- Test: `test/services/noteModel.test.js` (both sides together, fake provider).

## Model registry

`src/models/modelRegistryData.json` is the single source of truth for speech models and the names shown for language models. `ModelRegistry.ts` is its typed wrapper. `meethu-mobile` keeps hand-updated copies of its catalog, endpoint rules and prompts, so change those by hand too.

## Keys

API keys are encrypted with `safeStorage` (`SECRET_KEYS`, `environment.js`); other settings go to `.env`. The OpenRouter, Anthropic and own-server keys live in the copilot settings (`src/copilot/main/settings.js`) and never reach a window. The own-server key is dropped when the address moves to another host.

## Company accounts

`helpers/meethuAccount.js` signs a `@pgagi.in` person in with Google and talks to the key server in `server/` (deploy steps: `server/README.md`). The app holds no company key: the copilot's OpenRouter setting is the placeholder `COMPANY_KEY`, and `copilot/core/callModel.js` sends those calls to `<server>/or/…` with the Google ID token. The server adds the company key, and refuses once the person's weekly spend (Redis) is used up. Soniox keys are short-lived, refused once the week's Soniox spend (Soniox usage logs) is used up. A person's own keys win. Soniox file uploads need an own key: temporary keys are for realtime only. The one consent also asks for calendar access and connects Google Calendar; without `GOOGLE_CALENDAR_CLIENT_ID` the calendar uses the sign-in client.
