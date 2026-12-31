// The app's model calls pass through here: the company key is added, and each person's cost is counted.
const { companyEmail, refuse, failure } = require("../lib/shared");
const spend = require("../lib/spend");

const PATHS = new Set(["chat/completions", "embeddings", "systemone"]);

// The last cost OpenRouter reported (the final event of a stream). The decision model may report
// only tokens, priced at $0.02 a million.
function costOf(text) {
  const costs = [...text.matchAll(/"cost":\s*([0-9.]+(?:e-?[0-9]+)?)/gi)];
  if (costs.length) return Number(costs.at(-1)[1]);
  const tokens = /"input_tokens":\s*([0-9]+)/.exec(text);
  return tokens ? Number(tokens[1]) * 0.02e-6 : 0;
}

module.exports = async (req, res) => {
  try {
    if (req.method !== "POST") throw failure(405, "method_not_allowed");
    const path = String(req.query.path || "");
    if (!PATHS.has(path)) throw failure(404, "not_found");
    const email = await companyEmail(req);
    if ((await spend.spent(email)) >= Number(process.env.WEEKLY_OPENROUTER_USD || 2)) {
      return res.status(402).json({
        error: { message: "Your weekly AI limit is used up. It resets on Monday." },
      });
    }
    const upstream = await fetch(`https://openrouter.ai/api/v1/${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(req.body),
    });
    res.statusCode = upstream.status;
    res.setHeader("Content-Type", upstream.headers.get("content-type") || "application/json");
    res.setHeader("Cache-Control", "no-store");
    // Read to the end even if the app hangs up: what was generated is still paid for.
    const decoder = new TextDecoder();
    let tail = "";
    for await (const chunk of upstream.body) {
      res.write(chunk);
      tail = (tail + decoder.decode(chunk, { stream: true })).slice(-4000);
    }
    await spend.add(email, costOf(tail)).catch((error) => console.error(error.message));
    return res.end();
  } catch (error) {
    if (res.headersSent) return res.end();
    return refuse(res, error);
  }
};
