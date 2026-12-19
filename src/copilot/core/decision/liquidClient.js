// Thin client for a D1 System One endpoint (OpenRouter or Liquid direct). One quick retry on a network drop only
// (a late decision is worth less than none), and the caller fails quiet. The key never leaves main.
const ERROR = {
  NO_KEY: "no_key",
  TIMEOUT: "timeout",
  HTTP: "http",
  NETWORK: "network",
  BAD_BODY: "bad_body",
};

// The low-level reason behind "fetch failed" (ETIMEDOUT, UND_ERR_CONNECT_TIMEOUT, ECONNRESET...). An
// AggregateError cause (dual-stack connect) lists the code of every address tried.
function causeOf(error) {
  const c = error?.cause;
  if (!c) return undefined;
  const codes = Array.isArray(c.errors) ? c.errors.map((e) => e?.code).filter(Boolean) : [];
  return codes.length ? `${c.code ?? c.name}[${codes.join(",")}]` : (c.code ?? c.name);
}

// One quick retry on a network failure when enough of the time budget is left (a dropped first connect).
const RETRY_AFTER_MS = 150;
const RETRY_MIN_LEFT_MS = 600;

function createLiquidClient({ apiKey, url, model, timeoutMs, fetchImpl = fetch }) {
  async function systemOne(req) {
    const started = performance.now();
    try {
      return await attempt(req, timeoutMs);
    } catch (error) {
      if (error.code !== ERROR.NETWORK || req.signal?.aborted) throw error;
      const left = timeoutMs - (performance.now() - started) - RETRY_AFTER_MS;
      if (left < RETRY_MIN_LEFT_MS) throw error;
      await new Promise((r) => setTimeout(r, RETRY_AFTER_MS));
      try {
        return await attempt(req, left);
      } catch (second) {
        second.retried = true;
        throw second;
      }
    }
  }
  async function attempt({ state, questions, images, signal }, budgetMs) {
    if (!apiKey) throw Object.assign(new Error("No decision API key"), { code: ERROR.NO_KEY });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budgetMs);
    signal?.addEventListener("abort", () => controller.abort(), { once: true });
    const started = performance.now();
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        // OpenRouter rejects a top-level `images`: pictures ride in `state`, which becomes an array.
        body: JSON.stringify({
          model,
          state: images?.length
            ? [state, ...images.map((url) => ({ type: "image_url", image_url: { url } }))]
            : state,
          questions,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw Object.assign(new Error(`Liquid ${res.status}: ${detail.slice(0, 160)}`), {
          code: ERROR.HTTP,
          status: res.status,
        });
      }
      const body = await res.json().catch(() => null);
      if (!body?.answers)
        throw Object.assign(new Error("Liquid response had no answers"), { code: ERROR.BAD_BODY });
      return {
        answers: body.answers,
        inputTokens: body.usage?.input_tokens ?? null,
        usage: body.usage ?? null, // whatever the endpoint reports (tokens, and cost when it says)
        ms: performance.now() - started,
      };
    } catch (error) {
      if (error.code) throw error;
      throw Object.assign(error, {
        code: controller.signal.aborted ? ERROR.TIMEOUT : ERROR.NETWORK,
        cause_code: causeOf(error),
      });
    } finally {
      clearTimeout(timer);
    }
  }
  return { systemOne };
}

module.exports = { createLiquidClient, causeOf, ERROR };
