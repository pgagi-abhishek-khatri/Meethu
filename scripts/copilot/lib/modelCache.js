// Record/replay for OpenRouter calls, so the meeting simulator and its judge can run again without paying.
//
// installModelCache() wraps globalThis.fetch. Every OpenRouter request is keyed by what decides its answer
// (D1: model + state + questions; chat: model + messages + whether tools are on; embeddings: model + input).
// A recorded answer is replayed with its recorded timing (first byte, stream chunks), so latencies in the report
// stay real. A miss:
//   mode "offline" (default): never reaches OpenRouter. D1 and embeddings answer 503 (the engine treats it as a
//                             failed call and waits); a chat call gets a short card marked [offline].
//   mode "record":            calls OpenRouter once and saves the answer; stops paying past maxCost (then offline).
//   mode "live":              no cache at all.
// seedFromTraces() fills the cache from session traces (COPILOT_LOG=1 rows `d1` and `answer_call`) of runs that
// already paid, so the same moments replay for free. Those rows hold question names, not texts, and no model for
// the answer, so they are stored under a loose key that is tried only after the exact one.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const OPENROUTER = /^https:\/\/openrouter\.ai\//;
const hash = (v) => crypto.createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 32);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Loose keys (seeded traces only) leave out what an old trace can't reproduce: the rolling summary (its call was
// never traced) and the rest of D1's state, so a seeded replay is close to the paid run, not identical.
const d1Lines = (state) => (Array.isArray(state) ? state[0] : state)?.new_text ?? null;
const noSummary = (messages) =>
  (messages ?? []).map((m) =>
    typeof m.content === "string" ? { ...m, content: m.content.replace(/<summary>[\s\S]*?<\/summary>/g, "") } : m
  );

function keysFor(url, body) {
  if (/\/systemone$/.test(url))
    return {
      kind: "d1",
      exact: hash(["d1", body.model, body.state, body.questions]),
      loose: hash(["d1~", d1Lines(body.state), Object.keys(body.questions ?? {}).sort()]),
    };
  if (/\/chat\/completions$/.test(url))
    return {
      kind: "chat",
      // thinking off is its own key; other settings keep the old one, so earlier recordings still replay
      exact: hash([
        "chat",
        body.model,
        body.messages,
        !!body.tools,
        ...(body.reasoning?.enabled === false && /claude/.test(body.model) ? ["no-thinking"] : []),
        // a DeepSeek card is asked twice, with and without thinking: a replay must not answer one with the other
        ...(body.stream && /deepseek/.test(body.model) ? [body.reasoning?.enabled === false ? "quick" : "thinks"] : []),
      ]),
      loose: hash(["chat~", noSummary(body.messages)]),
    };
  if (/\/embeddings$/.test(url)) return { kind: "embed", exact: hash(["embed", body.model, body.input]) };
  return { kind: "other", exact: hash(["other", url, body]) };
}

// The cost OpenRouter reports in a JSON body or in the usage event of a stream.
function costOf(text) {
  let cost = 0;
  for (const m of text.matchAll(/"cost"\s*:\s*([0-9.eE-]+)/g)) cost = Math.max(cost, Number(m[1]) || 0);
  return cost;
}

function sseOf(text, usage) {
  const chunk = (o) => `data: ${JSON.stringify(o)}\n\n`;
  const pieces = String(text).match(/[\s\S]{1,40}/g) ?? [];
  return [
    ...pieces.map((p) => chunk({ choices: [{ delta: { content: p } }] })),
    chunk({ choices: [{ delta: {}, finish_reason: "stop" }], ...(usage ? { usage } : {}) }),
    "data: [DONE]\n\n",
  ];
}

// A recorded entry back into a Response: headers at `firstMs`, then each chunk at its offset.
function replay(entry, signal) {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    async start(ctrl) {
      let at = entry.firstMs ?? 0;
      await sleep(at);
      for (const [ms, text] of entry.chunks) {
        if (signal?.aborted) return ctrl.error(signal.reason ?? new DOMException("aborted", "AbortError"));
        if (ms > at) await sleep(ms - at);
        at = Math.max(at, ms);
        ctrl.enqueue(enc.encode(text));
      }
      ctrl.close();
    },
  });
  return new Response(body, { status: entry.status, headers: { "content-type": entry.contentType } });
}

function offlineAnswer(kind, stream) {
  if (kind === "chat") {
    const text = "> **[offline]** no recorded answer for this moment";
    if (!stream)
      return {
        status: 200,
        contentType: "application/json",
        firstMs: 50,
        chunks: [[50, JSON.stringify({ choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }] })]],
      };
    return { status: 200, contentType: "text/event-stream", firstMs: 50, chunks: sseOf(text).map((c) => [50, c]) };
  }
  const chunks = [[0, JSON.stringify({ error: { message: "offline: no recorded answer" } })]];
  return { status: 503, contentType: "application/json", firstMs: 20, chunks };
}

function installModelCache({ dir, mode = "offline", maxCost = 0.5, log = () => {}, onMiss = () => {} }) {
  const stats = { hits: 0, looseHits: 0, misses: 0, recorded: 0, offline: 0, spent: 0, byKind: {} };
  if (mode === "live") return { stats, uninstall: () => {} };
  fs.mkdirSync(dir, { recursive: true });
  const file = (key) => path.join(dir, `${key}.json`);
  const read = (key) => {
    try {
      return key ? JSON.parse(fs.readFileSync(file(key), "utf8")) : null;
    } catch {
      return null;
    }
  };
  const realFetch = globalThis.fetch;
  let capped = false;

  globalThis.fetch = async function cachedFetch(input, init = {}) {
    const url = typeof input === "string" ? input : (input?.url ?? String(input));
    // A BYOK Anthropic call would slip past the cache and its cost cap: refuse it, and the OpenRouter fallback is cached.
    if (url.startsWith("https://api.anthropic.com/"))
      return new Response(
        JSON.stringify({ error: { message: "offline: Anthropic calls are not cached" } }),
        { status: 401, headers: { "content-type": "application/json" } }
      );
    if (!OPENROUTER.test(url) || typeof init.body !== "string") return realFetch(input, init);
    let body;
    try {
      body = JSON.parse(init.body);
    } catch {
      return realFetch(input, init);
    }
    const keys = keysFor(url, body);
    const tally = (what) => {
      const k = (stats.byKind[keys.kind] ??= {});
      k[what] = (k[what] ?? 0) + 1;
    };
    const exact = read(keys.exact);
    const hit = exact ?? read(keys.loose);
    if (hit) {
      stats.hits++;
      if (!exact) stats.looseHits++;
      tally("hit");
      return replay(hit, init.signal);
    }
    stats.misses++;
    tally("miss");
    onMiss({ kind: keys.kind, url, body });
    if (mode !== "record" || capped) {
      stats.offline++;
      return replay(offlineAnswer(keys.kind, body.stream), init.signal);
    }
    if (stats.spent >= maxCost) {
      capped = true;
      log(`model cache: spent $${stats.spent.toFixed(3)} (cap $${maxCost}); the rest runs offline`);
      stats.offline++;
      return replay(offlineAnswer(keys.kind, body.stream), init.signal);
    }
    // Record: pass the stream through as it arrives, keeping each chunk's offset.
    const t0 = Date.now();
    const res = await realFetch(input, init);
    const firstMs = Date.now() - t0;
    const chunks = [];
    const dec = new TextDecoder();
    const reader = res.body?.getReader();
    const save = () => {
      const all = chunks.map((c) => c[1]).join("");
      const cost = costOf(all);
      stats.spent += cost;
      if (res.status !== 200) return; // errors are not answers: the next run tries again
      stats.recorded++;
      fs.writeFileSync(
        file(keys.exact),
        JSON.stringify({ kind: keys.kind, model: body.model, status: res.status, contentType: res.headers.get("content-type"), firstMs, cost, chunks })
      );
    };
    if (!reader) return res;
    const tee = new ReadableStream({
      async pull(ctrl) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            save();
            return ctrl.close();
          }
          chunks.push([Date.now() - t0, dec.decode(value, { stream: true })]);
          ctrl.enqueue(value);
        } catch (e) {
          ctrl.error(e);
        }
      },
      cancel: (why) => reader.cancel(why),
    });
    return new Response(tee, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
  return {
    stats,
    uninstall: () => {
      globalThis.fetch = realFetch;
    },
  };
}

// Paid traces -> loose cache entries. Returns how many entries were written.
function seedFromTraces(dir, traceFiles) {
  fs.mkdirSync(dir, { recursive: true });
  let n = 0;
  const put = (key, entry) => {
    const f = path.join(dir, `${key}.json`);
    if (fs.existsSync(f)) return;
    fs.writeFileSync(f, JSON.stringify({ seeded: true, ...entry }));
    n++;
  };
  for (const tf of traceFiles) {
    for (const line of fs.readFileSync(tf, "utf8").split("\n")) {
      if (!line.includes('"type":"d1"') && !line.includes('"type":"answer_call"')) continue;
      let r;
      try {
        r = JSON.parse(line);
      } catch {
        continue;
      }
      if (r.type === "d1" && r.answers) {
        const ms = Math.round(r.ms ?? 1000);
        const json = JSON.stringify({ answers: r.answers, usage: { input_tokens: r.inputTokens ?? null } });
        put(hash(["d1~", d1Lines(r.state), [...(r.questions ?? [])].sort()]), {
          kind: "d1",
          status: 200,
          contentType: "application/json",
          firstMs: ms,
          chunks: [[ms, json]],
        });
      } else if (r.type === "answer_call" && Array.isArray(r.messages) && typeof r.text === "string") {
        const first = Math.round(r.firstTokenMs ?? 1500);
        const total = Math.max(first, Math.round(r.totalMs ?? first));
        const parts = sseOf(r.text, r.usage);
        put(hash(["chat~", noSummary(r.messages)]), {
          kind: "chat",
          status: 200,
          contentType: "text/event-stream",
          firstMs: first,
          chunks: parts.map((c, i) => [first + Math.round(((total - first) * i) / Math.max(1, parts.length - 1)), c]),
        });
      }
    }
  }
  return n;
}

module.exports = { installModelCache, seedFromTraces, keysFor };

// node scripts/copilot/lib/modelCache.js seed <run dir or trace file...> [--cache <dir>]
if (require.main === module) {
  const argv = process.argv.slice(2);
  const ci = argv.indexOf("--cache");
  const dir = path.resolve(ci >= 0 ? argv.splice(ci, 2)[1] : path.join(__dirname, "../../../copilot-logs/model-cache"));
  if (argv[0] !== "seed" || argv.length < 2) {
    console.log("usage: node scripts/copilot/lib/modelCache.js seed <run dirs or session .jsonl files...> [--cache <dir>]");
    process.exit(2);
  }
  const files = argv.slice(1).flatMap((p) => {
    if (p.endsWith(".jsonl")) return [p];
    const s = path.join(p, "sessions");
    return fs.existsSync(s) ? fs.readdirSync(s).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(s, f)) : [];
  });
  console.log(`seeded ${seedFromTraces(dir, files)} answers from ${files.length} traces into ${dir}`);
}
