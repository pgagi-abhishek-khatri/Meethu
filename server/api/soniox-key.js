const { handler, json } = require("../lib/shared");

const SONIOX = "https://api.soniox.com/v1";
const USD_PER_STREAM_HOUR = 0.12;
const STREAMS = 2; // a meeting is heard twice: microphone and computer audio

function weekStart(now) {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7)); // Monday, like OpenRouter
  return day;
}

async function spentThisWeek(email, auth) {
  const now = new Date();
  let spent = 0;
  let cursor = "";
  do {
    const query = new URLSearchParams({
      start_time: weekStart(now).toISOString(),
      end_time: now.toISOString(),
      limit: "1000",
      ...(cursor && { cursor }),
    });
    const page = await json(`${SONIOX}/usage-logs?${query}`, { headers: auth });
    for (const log of page.usage_logs || []) {
      if (log.client_reference_id === email) spent += Number(log.cost_usd) || 0;
    }
    cursor = page.next_page_cursor || "";
  } while (cursor);
  return spent;
}

module.exports = handler(async (email) => {
  const auth = { Authorization: `Bearer ${process.env.SONIOX_API_KEY}` };
  const left = Number(process.env.WEEKLY_SONIOX_USD || 3) - (await spentThisWeek(email, auth));
  // ponytail: Soniox logs a stream when it ends, so a meeting in progress can run past the limit
  // by its own length. Reserve minutes in Redis if that ever matters.
  const seconds = Math.min(18000, Math.floor((left / (USD_PER_STREAM_HOUR * STREAMS)) * 3600));
  if (seconds < 60) throw Object.assign(new Error("weekly_limit"), { status: 429 });
  const made = await json(`${SONIOX}/auth/temporary-api-key`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({
      usage_type: "transcribe_websocket",
      expires_in_seconds: 3600,
      max_session_duration_seconds: seconds,
      client_reference_id: email,
    }),
  });
  return { apiKey: made.api_key };
});
