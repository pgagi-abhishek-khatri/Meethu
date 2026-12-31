// Manual check: node scripts/copilot/ping-ai.js [--loop N] [--every MS] [--v4first]
// Sends one tiny request with the copilot's default model and prints the latency.
// --loop N --every MS: N requests, one per MS, then a histogram of failure causes (run it during a real call).
// --v4first applies the same connect settings main.js sets, to compare before/after.
require("dotenv").config({ path: require("path").join(__dirname, "../../.env") });
const { getCopilotAiConfig } = require("../../src/copilot/config/aiDefaults");

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i < 0 ? d : (process.argv[i + 1] ?? true);
};
if (process.argv.includes("--v4first")) {
  require("node:net").setDefaultAutoSelectFamilyAttemptTimeout(2000);
  require("node:dns").setDefaultResultOrder("ipv4first");
}

async function loop(n, every) {
  const { baseUrl, model, apiKey } = getCopilotAiConfig();
  const causes = {};
  const ms = [];
  for (let i = 0; i < n; i++) {
    const t = Date.now();
    try {
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, max_tokens: 5, messages: [{ role: "user", content: "ok" }] }),
        signal: AbortSignal.timeout(4000),
      });
      await res.text();
      ms.push(Date.now() - t);
      if (!res.ok) causes[`http_${res.status}`] = (causes[`http_${res.status}`] ?? 0) + 1;
    } catch (e) {
      const c = e.cause?.code ?? e.cause?.name ?? e.name;
      const sub = (e.cause?.errors ?? []).map((x) => x.code).join(",");
      const k = sub ? `${c}[${sub}]` : c;
      causes[k] = (causes[k] ?? 0) + 1;
    }
    await new Promise((r) => setTimeout(r, Math.max(0, every - (Date.now() - t))));
  }
  ms.sort((a, b) => a - b);
  const fails = Object.values(causes).reduce((a, b) => a + b, 0);
  console.log({ n, ok: ms.length, fails, p50: ms[ms.length >> 1], p90: ms[Math.floor(ms.length * 0.9)], causes });
  process.exit(fails <= 1 ? 0 : 1);
}

(async () => {
  if (arg("loop")) return loop(Number(arg("loop")), Number(arg("every", 1000)));
  const { baseUrl, model, apiKey } = getCopilotAiConfig();
  if (!apiKey) {
    console.error("OPENROUTER_API_KEY is missing from .env");
    process.exit(1);
  }
  const started = Date.now();
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 20,
      messages: [{ role: "user", content: "Reply with the single word: ok" }],
    }),
  });
  const body = await res.json().catch(() => ({}));
  const ms = Date.now() - started;
  if (!res.ok) {
    console.error(`HTTP ${res.status}`, JSON.stringify(body.error || body));
    process.exit(1);
  }
  console.log({
    model: body.model,
    provider: body.provider,
    ms,
    reply: body.choices?.[0]?.message?.content,
  });
})();
