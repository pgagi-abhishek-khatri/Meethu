// The decider over ordinary chat completions, for a server without OpenRouter's decision API. Same call and
// answer shape as liquidClient. NOT TESTED on real meetings: the thresholds in config.js were measured with
// the decision model, and a chat model's numbers are not calibrated like its probabilities.
const { callModel } = require("../callModel");
const { ERROR } = require("./liquidClient");

const SYSTEM = `You judge one moment of a live meeting. Read STATE, then answer every question.
Reply with one JSON object and nothing else. For a "yes/no" question give the probability of yes, 0 to 1.
For a "pick one" question give {"choice": "<option key>", "confidence": 0 to 1}.`;

const askFor = (name, q) =>
  q.type === "choice"
    ? `${name} (pick one): ${q.instructions}\n${Object.entries(q.criteria)
        .map(([k, v]) => `  ${k}: ${v}`)
        .join("\n")}`
    : `${name} (yes/no): ${q.instructions}`;

const unit = (v) => (typeof v === "number" && v >= 0 && v <= 1 ? v : null);

// Anything missing or malformed is left out, which the policy reads as "wait".
function toAnswers(questions, json) {
  const answers = {};
  for (const [name, q] of Object.entries(questions)) {
    const v = json?.[name];
    if (q.type !== "choice") {
      if (unit(v) != null) answers[name] = { type: "noul", noul: v };
    } else if (v && Object.hasOwn(q.criteria, v.choice)) {
      const p = unit(v.confidence) ?? 0.5;
      answers[name] = {
        type: "choice",
        choice: v.choice,
        probabilities: { [v.choice]: p },
        confidence: p,
      };
    }
  }
  return answers;
}

function createChatDecider({ apiKey, baseUrl, compat, model, fetchImpl, timeoutMs = 8000 }) {
  return {
    async systemOne({ state, questions, images, signal }) {
      const started = performance.now();
      const text = `STATE:\n${typeof state === "string" ? state : JSON.stringify(state)}\n\nQUESTIONS:\n${Object.entries(
        questions
      )
        .map(([n, q]) => askFor(n, q))
        .join("\n")}`;
      const timeout = AbortSignal.timeout(timeoutMs);
      let res;
      try {
        res = await callModel(
          { apiKey, baseUrl, compat },
          "/chat/completions",
          {
            model,
            temperature: 0,
            max_tokens: 500,
            messages: [
              { role: "system", content: SYSTEM },
              {
                role: "user",
                content: images?.length
                  ? [
                      { type: "text", text },
                      ...images.map((url) => ({ type: "image_url", image_url: { url } })),
                    ]
                  : text,
              },
            ],
          },
          { fetchImpl, signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
        );
      } catch (error) {
        throw Object.assign(new Error(error.message), {
          code: timeout.aborted ? ERROR.TIMEOUT : ERROR.NETWORK,
        });
      }
      if (!res.ok)
        throw Object.assign(new Error(`decider ${res.status}`), {
          code: ERROR.HTTP,
          status: res.status,
        });
      const body = await res.json().catch(() => null);
      let json = null;
      try {
        json = JSON.parse(/\{[\s\S]*\}/.exec(body?.choices?.[0]?.message?.content ?? "")[0]);
      } catch {
        throw Object.assign(new Error("decider reply was not JSON"), { code: ERROR.BAD_BODY });
      }
      return {
        answers: toAnswers(questions, json),
        inputTokens: body.usage?.prompt_tokens ?? null,
        usage: body.usage ?? null,
        ms: performance.now() - started,
      };
    },
  };
}

module.exports = { createChatDecider, toAnswers };
