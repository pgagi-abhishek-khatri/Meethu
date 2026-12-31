// Two-phase lookup for a meeting moment, so code and documents are chosen by what the question is about, never by
// shared words:
//   1. plan()   one fast model call frames the ONE question the USER needs answered now (resolving "it", "those
//               changes" from the meeting) and says where its answer lives: which repository files (by what they must
//               contain), which recent commits, and what to search the documents for.
//   2. ranges() only for chosen files too long to read whole: a second, tiny call picks line ranges from each file's
//               outline (its functions and classes with their lines).
// Reading the files and commits is the caller's job (service.js: git-tracked, non-secret, redacted, capped).
// Electron-free; `fetchImpl` is injectable so tests need no network.
const { postJson, BASE } = require("./openrouter");
const { callModel } = require("../core/callModel");
const { noThinking, planRouting } = require("../config/budgets");

const MAX_FILES = { fast: 5, deep: 8 };
const MAX_COMMITS = 3;
const SHA = /^[0-9a-f]{7,40}$/i;
const STYLES = new Set(["fact", "explain", "plan"]);

const PLAN_SYSTEM = `You plan the lookup for a silent copilot in a live meeting. The USER (the person you help) is talking with others about their own project. Your reply decides what gets read before the copilot answers, so be exact.

1. QUESTION: from the latest lines, the summary and any typed question, write the ONE question the USER needs answered right now as a precise, standalone question. Resolve "it", "those things", "the changes", "the email" from the context; keep every name, number and term. The lines come from speech recognition: when a term makes no sense, use the project's own term that sounds like it. If the USER typed a question, keep its meaning exactly.
2. NEEDS: where the answer is.
   - code: the repository source shows it (how something works, whether something is built or done, what a limit or setting really is).
   - changes: recent commits show it (what changed or was done lately, whether a requested change was made).
   - docs: the project documents show it (plans, requirements, specs, policies, client emails, what was agreed or asked for).
   A question about whether what was asked for was built needs docs AND code (and changes when it is recent work).
   Set all three to false for small talk, opinions, or when the transcript itself already answers it.
3. FILES: when code is needed, the repository files whose CONTENT must be read to answer, most important first, at most {maxFiles}. Pick by what a file must contain (the module that implements the behaviour, its config, its tests when they state the rule), never because its name shares a word with the question. Copy paths exactly from the repository list; never invent one.
4. COMMITS: when changes are needed, at most ${MAX_COMMITS} commits from the recent commits list whose subjects are about the question (their diffs will be read). Copy the short hashes exactly.
5. TERMS: when code is needed, up to 4 names the source, its settings or its docs would use for this (an option, attribute, setting, route, library or error name, like "trust proxy", "maxRetries", "MySQL"), most telling first. Guess the usual name. Every file containing them is looked at too, so they find what the file list does not show. Never a word that is all over the project.
6. DOC_QUERIES: when docs are needed, up to 3 short search queries (at most 12 words each) in the words a document would use for the fact (a section title, a requirement, a feature name); numbers as digits.
7. STYLE: the shape the answer needs. "fact": a direct fact, number or yes/no. "explain": how or why something works, whether something is possible or done, or a comparison: the answer must give the reasoning. "plan": how to build, add, implement, change or approach something: the answer must give concrete steps.
8. SITUATION: one sentence on what is going on in the meeting right now and what the USER needs from you (for example "The USER is proposing a new feature to the client and needs a feasibility check grounded in the current code").
For "explain" and "plan" about something new or a change, choose the files it would build on or plug into: where the data it needs lives, the closest existing feature, and the plan or roadmap documents.

Reply with one JSON object and nothing else:
{"question": "...", "situation": "...", "style": "fact", "needs": {"code": false, "changes": false, "docs": false}, "files": [], "commits": [], "terms": [], "doc_queries": []}`;

// Someone is waiting: the sentence about the situation is left out (0.3 s of writing, and the card reads the talk itself).
const BRIEF_PLAN_SYSTEM = PLAN_SYSTEM.replace(/^8\. SITUATION:.*\n/m, "").replace(
  '"situation": "...", ',
  ""
);

// The same plan when no repository is connected: nothing about code, so it writes a third fewer tokens while the card waits.
const DOCS_PLAN_SYSTEM = `You plan the lookup for a silent copilot in a live meeting. The USER (the person you help) is talking with others about their own project. Your reply decides what gets read in the project documents before the copilot answers, so be exact.

1. QUESTION: from the latest lines, the summary and any typed question, write the ONE question the USER needs answered right now as a precise, standalone question. Resolve "it", "those things", "the changes", "the email" from the context; keep every name, number and term. The lines come from speech recognition: when a term makes no sense, use the project's own term that sounds like it. If the USER typed a question, keep its meaning exactly.
2. DOCS: true when the project documents show the answer (plans, requirements, specs, policies, client emails, what was agreed or asked for); false for small talk, opinions, or when the transcript itself already answers it.
3. DOC_QUERIES: up to 3 short search queries (at most 8 words each) in the words a document would use for the fact (a section title, a requirement, a feature name); numbers as digits.
4. STYLE: "fact": a direct fact, number or yes/no. "explain": how or why something works, whether something is possible or done, or a comparison. "plan": how to build, add, implement, change or approach something.

Reply with one JSON object on one line and nothing else:
{"question": "...", "doc_queries": [], "style": "fact", "docs": true}`;

const RANGES_SYSTEM = `You choose which parts of long source files to read to answer a question. Each file comes with its outline: its classes, functions and constants with their line ranges. Pick the ranges whose code answers the question: at most 2 per file, each at most {maxLines} lines; include a function's whole body. When the outline does not show where the answer is, take the first range that defines the file's main behaviour.
Reply with one JSON object and nothing else: {"ranges": [{"file": "path", "start": 1, "end": 80}]}`;

// The first {...} in a reply, parsed; models sometimes wrap JSON in a fence or add a word before it.
function parseJson(text) {
  const s = String(text ?? "");
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    return null;
  }
}

const strList = (v, max, len = 300) =>
  (Array.isArray(v) ? v : [])
    .filter((x) => typeof x === "string" && x.trim())
    .map((x) => x.trim().slice(0, len))
    .slice(0, max);

// The plan's text as it is written. `onText` sees it grow, so the search can start before the plan is finished.
async function streamText(
  body,
  { apiKey, baseUrl = BASE, compat, fetchImpl = fetch, timeoutMs, signal, onText }
) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const res = await callModel(
    { apiKey, baseUrl, compat },
    "/chat/completions",
    { ...body, stream: true },
    { fetchImpl, signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
  );
  if (!res.ok) throw Object.assign(new Error(`plan ${res.status}`), { code: `http_${res.status}` });
  let text = "";
  let usage = null;
  let buf = "";
  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
      let data;
      try {
        data = JSON.parse(line.slice(5));
      } catch {
        continue; // a malformed line is skipped
      }
      if (data.error)
        throw Object.assign(new Error(data.error.message ?? "stream error"), {
          code: "stream_error",
        });
      usage = data.usage ?? usage;
      const piece = data.choices?.[0]?.delta?.content;
      if (piece) onText((text += piece));
    }
  }
  return { text, usage };
}

// The finished "question" value of a plan still being written, or null.
function questionSoFar(text) {
  const m = /"question"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(text);
  try {
    return m ? JSON.parse(m[1]).trim().slice(0, 400) : null;
  } catch {
    return null;
  }
}

// A model's plan, made safe: unknown fields dropped, lists capped, file paths kept only when the repository has them.
function normalizePlan(raw, { known = null, deep = false } = {}) {
  if (!raw || typeof raw !== "object") return null;
  const question = typeof raw.question === "string" ? raw.question.trim().slice(0, 400) : "";
  if (!question) return null;
  const n = raw.needs && typeof raw.needs === "object" ? raw.needs : { docs: raw.docs };
  const needs = { code: n.code === true, changes: n.changes === true, docs: n.docs === true };
  const files = [
    ...new Set(
      strList(raw.files, 20, 400)
        .map((f) => f.replace(/^\.?\/+/, "").replace(/\\/g, "/"))
        .filter((f) => !known || known(f))
    ),
  ].slice(
    0,
    deep || raw.style === "plan" || raw.style === "explain" ? MAX_FILES.deep : MAX_FILES.fast
  );
  const commits = [...new Set(strList(raw.commits, 6, 40).filter((c) => SHA.test(c)))].slice(
    0,
    MAX_COMMITS
  );
  const docQueries = strList(raw.doc_queries ?? raw.docQueries, 3, 160);
  const terms = strList(raw.terms, 4, 60);
  const style = STYLES.has(raw.style) ? raw.style : "fact";
  const situation = typeof raw.situation === "string" ? raw.situation.trim().slice(0, 300) : "";
  return { question, situation, style, needs, files, commits, terms, docQueries };
}

// The repository's tracked files as a compact tree: one line per directory, its file names after it. Directories over
// the budget collapse to a count, deepest first, so the top of the tree always stays readable.
function formatTree(paths, { maxChars = 9000 } = {}) {
  const byDir = new Map();
  for (const p of paths) {
    const i = p.lastIndexOf("/");
    const dir = i < 0 ? "." : p.slice(0, i);
    const name = i < 0 ? p : p.slice(i + 1);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(name);
  }
  const dirs = [...byDir.keys()].sort();
  const line = (d, collapsed) =>
    collapsed ? `${d}/ (${byDir.get(d).length} files)` : `${d}/: ${byDir.get(d).sort().join(", ")}`;
  const collapsed = new Set();
  const render = () => dirs.map((d) => line(d, collapsed.has(d))).join("\n");
  let text = render();
  // Collapse the biggest, deepest directories until it fits.
  const order = [...dirs].sort(
    (a, b) => b.split("/").length - a.split("/").length || byDir.get(b).length - byDir.get(a).length
  );
  for (const d of order) {
    if (text.length <= maxChars) break;
    collapsed.add(d);
    text = render();
  }
  return text.length > maxChars ? text.slice(0, maxChars) + "\n…" : text;
}

function createInvestigator({ apiKey, model, baseUrl, compat, fetchImpl, timeoutMs = 8000 }) {
  const call = async (system, user, { maxTokens, signal }) => {
    const res = await postJson(
      "/chat/completions",
      {
        model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        max_tokens: maxTokens,
        temperature: 0,
        reasoning: noThinking(model),
        ...planRouting(model),
        usage: { include: true },
      },
      { apiKey, baseUrl, compat, fetchImpl, retries: 0, timeoutMs, signal }
    );
    return {
      text: res.choices?.[0]?.message?.content ?? "",
      tokens: res.usage?.total_tokens ?? 0,
      cost: Number(res.usage?.cost) || 0,
    };
  };

  // repos: [{ name, tree, commits }] (commits: "abc1234 2026-11-30 subject" lines); docs: the documents' catalog.
  async function plan({
    typed = "",
    lines = "",
    summary = "",
    gist = "",
    docs = "",
    repos = [],
    deep = false,
    brief = false,
    known = null,
    signal,
    onQuestion = () => {}, // called once, as soon as the question is written: its embedding starts then
  }) {
    const maxFiles = MAX_FILES.deep; // a fact keeps only the first MAX_FILES.fast (normalizePlan)
    const user = [
      docs && `Project documents:\n${docs}`,
      ...repos.map((r) =>
        [
          `Repository ${r.name} (files):\n${r.tree}`,
          r.commits && `Recent commits in ${r.name} (newest first):\n${r.commits}`,
        ]
          .filter(Boolean)
          .join("\n\n")
      ),
      summary && `Meeting so far (summary):\n${summary}`,
      lines && `Latest lines:\n${lines}`,
      gist && `The moment, in short: ${gist}`,
      typed && `The USER typed this question: ${typed}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    let told = false;
    const { text, usage } = await streamText(
      {
        model,
        messages: [
          {
            role: "system",
            content: repos.length
              ? (brief ? BRIEF_PLAN_SYSTEM : PLAN_SYSTEM).replace("{maxFiles}", String(maxFiles))
              : DOCS_PLAN_SYSTEM,
          },
          { role: "user", content: user },
        ],
        max_tokens: 480,
        temperature: 0,
        reasoning: noThinking(model),
        ...planRouting(model),
        usage: { include: true },
      },
      {
        apiKey,
        baseUrl,
        compat,
        fetchImpl,
        timeoutMs,
        signal,
        onText(soFar) {
          const q = told ? null : questionSoFar(soFar);
          if (!q) return;
          told = true;
          onQuestion(q);
        },
      }
    );
    const r = { text, tokens: usage?.total_tokens ?? 0, cost: Number(usage?.cost) || 0 };
    const p = normalizePlan(parseJson(r.text), { known, deep });
    if (p && !repos.length) {
      p.needs.code = false;
      p.needs.changes = false;
      p.files = [];
      p.commits = [];
      p.terms = [];
    }
    return p ? { ...p, tokens: r.tokens, cost: r.cost } : null;
  }

  // outlines: [{ file, lines, outline }] (outline: "name (function): 10-42" lines).
  async function ranges({ question, outlines, maxLines = 120, signal }) {
    const user = [
      `Question: ${question}`,
      ...outlines.map((o) => `File ${o.file} (${o.lines} lines):\n${o.outline || "(no outline)"}`),
    ].join("\n\n");
    const r = await call(RANGES_SYSTEM.replace("{maxLines}", String(maxLines)), user, {
      maxTokens: 200,
      signal,
    });
    const files = new Map(outlines.map((o) => [o.file, o.lines]));
    const raw = parseJson(r.text)?.ranges;
    const out = [];
    for (const x of Array.isArray(raw) ? raw : []) {
      const total = files.get(x?.file);
      if (!total) continue;
      const start = Math.max(1, Math.min(Number(x.start) || 1, total));
      const end = Math.min(total, Math.max(start, Number(x.end) || start), start + maxLines - 1);
      if (out.filter((o) => o.file === x.file).length < 2) out.push({ file: x.file, start, end });
    }
    return out;
  }

  return { plan, ranges };
}

module.exports = {
  questionSoFar,
  createInvestigator,
  normalizePlan,
  parseJson,
  formatTree,
  PLAN_SYSTEM,
};
