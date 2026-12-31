// What each person has spent on models this week, as a running total in Redis.
const { json, weekStart } = require("./shared");

async function redis(...command) {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  const { result } = await json(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify(command),
  });
  return result;
}

const name = (email) => `spend:${weekStart().toISOString().slice(0, 10)}:${email}`;

const spent = async (email) => Number(await redis("GET", name(email))) || 0;

async function add(email, usd) {
  if (!(usd > 0)) return;
  await redis("INCRBYFLOAT", name(email), usd);
  await redis("EXPIRE", name(email), 14 * 24 * 3600);
}

module.exports = { spent, add };
