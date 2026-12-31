// The Test button: one small request per job that is set to the user's own server. OpenRouter jobs are not
// tried (the key check covers them, and these would cost money).
const { callModel } = require("../core/callModel");
const { JOBS, connectionFor } = require("../config/connections");
const { createChatDecider } = require("../core/decision/chatDecider");

const TIMEOUT_MS = 60000; // a local server may first have to load the model
// 8x8 red square
const RED =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC";

async function post(conn, path, body, fetchImpl) {
  const res = await callModel(conn, path, body, {
    fetchImpl,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const why = await res.text().catch(() => "");
    throw new Error(`The server said ${res.status}. ${why.replace(/\s+/g, " ").slice(0, 200)}`);
  }
  return res.json();
}

const chat = async (conn, content, fetchImpl) => {
  const r = await post(
    conn,
    "/chat/completions",
    { model: conn.model, messages: [{ role: "user", content }], max_tokens: 500 },
    fetchImpl
  );
  if (!String(r.choices?.[0]?.message?.content ?? "").trim())
    throw new Error("The server replied without any text.");
};

const CHECKS = {
  answer: async (conn, fetchImpl) => {
    await chat(conn, "Reply with the word ready.", fetchImpl);
    return "Replied.";
  },
  embed: async (conn, fetchImpl) => {
    const r = await post(conn, "/embeddings", { model: conn.model, input: ["test"] }, fetchImpl);
    const n = r.data?.[0]?.embedding?.length;
    if (!n) throw new Error("The server returned no embedding.");
    return `Returned a vector of ${n} numbers.`;
  },
  files: async (conn, fetchImpl) => {
    await chat(
      conn,
      [
        { type: "text", text: "What colour is this picture?" },
        { type: "image_url", image_url: { url: RED } },
      ],
      fetchImpl
    );
    return "Read a picture. PDFs, audio and video are not checked.";
  },
  decide: async (conn, fetchImpl) => {
    const r = await createChatDecider({
      ...conn,
      fetchImpl,
      timeoutMs: TIMEOUT_MS,
    }).systemOne({
      state: "USER: hello. CLIENT: what does the plan cost?",
      questions: { asked: { type: "noul", instructions: "Did someone ask a question?" } },
    });
    if (!r.answers.asked) throw new Error("The reply did not have the asked-for numbers.");
    return `Replied in ${Math.round(r.ms)} ms. Cards need it under a few seconds.`;
  },
};

async function testConnections(st, { fetchImpl = fetch } = {}) {
  const jobs = Object.keys(JOBS).filter((job) => st[JOBS[job].via] === "custom");
  return Promise.all(
    jobs.map(async (job) => {
      const conn = connectionFor(st, job);
      if (!conn)
        return { job, ok: false, message: "Enter the server address and a model name first." };
      try {
        return { job, ok: true, message: await CHECKS[job](conn, fetchImpl) };
      } catch (e) {
        const offline = e.name === "TypeError" || e.name === "TimeoutError";
        return {
          job,
          ok: false,
          message: offline ? "The server did not answer at that address." : e.message.slice(0, 300),
        };
      }
    })
  );
}

module.exports = { testConnections };
