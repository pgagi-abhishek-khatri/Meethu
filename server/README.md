# Meethu key server

Lets `@pgagi.in` users run the app on company keys, with a weekly limit each. Everyone else uses their own keys.

## Deploy (Vercel)

1. New project from this repo, **Root Directory** `server`, no build command.
2. Storage → Marketplace → Upstash Redis → connect it to the project (adds `KV_REST_API_URL` and `KV_REST_API_TOKEN`).
3. Environment variables:

| Name                        | Value                                                     |
| --------------------------- | --------------------------------------------------------- |
| `GOOGLE_CLIENT_ID`          | from the Desktop OAuth client                             |
| `OPENROUTER_MANAGEMENT_KEY` | openrouter.ai → Settings → Management keys                |
| `SONIOX_API_KEY`            | the company Soniox key                                    |
| `WEEKLY_OPENROUTER_USD`     | optional, default `2` (applies to keys made from then on) |
| `WEEKLY_SONIOX_USD`         | optional, default `3`                                     |
| `ALLOWED_DOMAIN`            | optional, default `pgagi.in`                              |

4. Deploy, then give the app `MEETHU_SERVER_URL=https://<project>.vercel.app`.

Limits reset Monday 00:00 UTC. To cut someone off, disable their key in OpenRouter and suspend their Google account.
