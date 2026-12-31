const { handler, json } = require("../lib/shared");

// OpenRouter shows a key only when it is made, so it is kept (in Redis) to hand out again.
// A new key on every sign-in would reset the person's weekly limit.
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

module.exports = handler(async (email) => {
  const name = `openrouter:${email}`;
  let key = await redis("GET", name);
  if (!key) {
    const made = await json("https://openrouter.ai/api/v1/keys", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.OPENROUTER_MANAGEMENT_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: `meethu ${email}`,
        limit: Number(process.env.WEEKLY_OPENROUTER_USD || 2),
        limit_reset: "weekly",
      }),
    });
    // NX: two sign-ins at once must end up with the same key.
    await redis("SET", name, made.key, "NX");
    key = await redis("GET", name);
  }
  return { email, openrouterKey: key };
});
