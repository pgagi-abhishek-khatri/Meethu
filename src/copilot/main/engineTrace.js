// The copilot engine's logs: the decisions log, and with COPILOT_LOG=1 a full per-session trace.
const fs = require("fs");
const path = require("path");
const { getDecisionEnv } = require("../core/decision");

function createEngineTrace({ env, logDir, now }) {
  const logFile = logDir ? path.join(logDir, "copilot-decisions.jsonl") : null;
  // COPILOT_LOG=1 (or COPILOT_DEBUG=1): a full per-session trace (transcript, scheduler verdicts,
  // defers, every D1 request/answer/error, summaries) in <logDir>/sessions/, for reading after a meeting.
  const verbose = env.COPILOT_LOG === "1" || env.COPILOT_DEBUG === "1";
  let traceFile = null;
  let sessionNo = 0;
  const trace = (record) => {
    if (!verbose || !logDir) return;
    try {
      if (!traceFile) {
        const dir = path.join(logDir, "sessions");
        fs.mkdirSync(dir, { recursive: true });
        traceFile = path.join(
          dir,
          `session-${new Date(now()).toISOString().replace(/[:.]/g, "-")}.jsonl`
        );
      }
      fs.appendFileSync(
        traceFile,
        JSON.stringify({ at: new Date(now()).toISOString(), session: sessionNo, ...record }) + "\n"
      );
    } catch {}
  };
  const wrapD1 = (base) =>
    verbose
      ? {
          async systemOne(req) {
            const t0 = now();
            try {
              const res = await base.systemOne(req);
              trace({
                type: "d1",
                model: getDecisionEnv(env).model,
                state: req.state,
                questions: Object.keys(req.questions ?? {}),
                answers: res.answers,
                inputTokens: res.inputTokens,
                ms: now() - t0,
              });
              return res;
            } catch (error) {
              trace({
                type: "d1_error",
                code: error.code,
                cause: error.cause_code,
                retried: error.retried,
                message: error.message,
                ms: now() - t0,
              });
              throw error;
            }
          },
        }
      : base;
  // Same trace for the query writer and the answer model: what each was given and what it returned.
  const wrapWriter = (base) =>
    verbose && base
      ? async (input) => {
          const t0 = now();
          try {
            const r = await base(input);
            trace({
              type: "query_writer",
              moment: input.moment,
              gist: input.gist,
              queries: r.queries,
              tokens: r.tokens,
              cost: r.cost,
              ms: now() - t0,
            });
            return r;
          } catch (error) {
            trace({
              type: "query_writer_error",
              code: error.code,
              message: error.message,
              ms: now() - t0,
            });
            throw error;
          }
        }
      : base;
  const wrapModel = (base) =>
    verbose && base
      ? async (opts) => {
          const t0 = now();
          try {
            const r = await base(opts);
            trace({
              type: "answer_call",
              tier: opts.tier,
              web: opts.web,
              model: opts.model ?? null,
              messages: opts.messages,
              text: r.text,
              usage: r.usage,
              firstTokenMs: r.firstTokenMs,
              totalMs: r.totalMs,
            });
            return r;
          } catch (error) {
            trace({
              type: "answer_error",
              code: error.code,
              cause: error.cause_code,
              message: error.message,
              ms: now() - t0,
            });
            throw error;
          }
        }
      : base;
  const log = (record) => {
    trace(record);
    if (!logFile) return;
    try {
      fs.mkdirSync(logDir, { recursive: true });
      fs.appendFileSync(
        logFile,
        JSON.stringify({ at: new Date(now()).toISOString(), ...record }) + "\n"
      );
    } catch {}
  };

  // Every meeting gets its own trace file, never a continuation of the last one.
  const newSession = () => {
    traceFile = null;
    sessionNo++;
  };
  return { trace, log, wrapD1, wrapWriter, wrapModel, newSession };
}

module.exports = { createEngineTrace };
