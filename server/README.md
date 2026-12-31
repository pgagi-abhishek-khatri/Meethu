# Meethu key server

Lets `@pgagi.in` users run the app on company keys, with a weekly limit each. Everyone else uses their own keys. The app holds only the person's Google sign-in token; model calls pass through this server, which adds the company key and counts the cost.

## Deploy (Vercel)

1. New project from this repo, **Root Directory** `server`, no build command.
2. Storage → Marketplace → **Upstash Redis** (free) → connect it to the project (adds `KV_REST_API_URL` and `KV_REST_API_TOKEN`).
3. Environment variables:

| Name                    | Value                                                              |
| ----------------------- | ------------------------------------------------------------------ |
| `GOOGLE_CLIENT_ID`      | from the Desktop OAuth client                                      |
| `OPENROUTER_API_KEY`    | the company OpenRouter key; set a credit limit on it in OpenRouter |
| `SONIOX_API_KEY`        | the company Soniox key                                             |
| `WEEKLY_OPENROUTER_USD` | optional, default `2` per person                                   |
| `WEEKLY_SONIOX_USD`     | optional, default `3` per person                                   |
| `ALLOWED_DOMAIN`        | optional, default `pgagi.in`                                       |

4. Redeploy, then give the app `MEETHU_SERVER_URL=https://<project>.vercel.app`.

Limits reset Monday 00:00 UTC. To cut someone off, suspend their Google account (takes effect within an hour).
