const { handler, json } = require("../lib/shared");
const store = require("../lib/store");

// OpenRouter shows a key only when it is made, so it is kept to hand out again.
// A new key on every sign-in would reset the person's weekly limit.
module.exports = handler(async (email) => {
  let key = await store.read(email);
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
    key = made.key;
    try {
      await store.write(email, key);
    } catch (error) {
      key = await store.read(email); // another sign-in wrote first
      if (!key) throw error;
    }
  }
  return { email, openrouterKey: key };
});
