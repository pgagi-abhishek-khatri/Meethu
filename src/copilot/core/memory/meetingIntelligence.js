// What earlier meetings left behind, as small structured notes the copilot can recall: client requirements, decisions,
// commitments, unresolved issues and topics, plus speaker-attributed transcript windows for keyword search.
// Rules do the work (so a two-minute meeting still has memory); a model, when given, writes a better ledger and a bad
// reply falls back to the rules. Electron-free: the store and the model are injected by the caller.

const { NEWCOMER_RULE } = require("../../prompts/main");

const MAX_ITEMS = 8;
const MAX_ITEM_CHARS = 200;
const MAX_LLM_TRANSCRIPT_CHARS = 12_000;
const MIN_LLM_TRANSCRIPT_CHARS = 200;

// One category per sentence, first match wins: a decision is not also a requirement.
const RULES = [
  [
    "decisions",
    /\b(?:(?:we|they|i)(?:'ve|\s+have)?\s+(?:decided|agreed|settled|chosen)|(?:we(?:'ll|\s+will)|let's)\s+(?:go with|use|adopt|take)|going with|decision\s+(?:is|was))\b/i,
  ],
  [
    "commitments",
    /\b(?:i(?:'ll|\s+will)|we(?:'ll|\s+will)|(?:will|can)\s+(?:send|share|follow up|get back|set up|schedule|prepare|review)|action item|to-?do)\b/i,
  ],
  [
    "requirements",
    /\b(?:we|they|client|customer)\s+(?:need|want|require)s?\b|\b(?:must|should)\s+(?:support|have|include)\b|\brequirements?\b/i,
  ],
  [
    "openIssues",
    /\b(?:not sure|unclear|tbd|to be decided|open question|still open|need to (?:check|find out|figure out)|don't know yet|who owns|unresolved)\b/i,
  ],
];

const SENTENCE_SPLIT = /(?<=[.!?])\s+/;
const norm = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const clip = (s, n) => (s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`);
const words = (s) => String(s).trim().split(/\s+/).filter(Boolean);

function rulesLedger({ segments, cards }) {
  const out = { decisions: [], commitments: [], requirements: [], openIssues: [] };
  const seen = new Set();
  for (const seg of segments) {
    for (const raw of String(seg.text ?? "").split(SENTENCE_SPLIT)) {
      const sentence = raw.trim();
      if (words(sentence).length < 5 || sentence.endsWith("?")) continue;
      const rule = RULES.find(([, re]) => re.test(sentence));
      if (!rule) continue;
      const [key] = rule;
      const text = clip(sentence, MAX_ITEM_CHARS);
      const id = `${key}|${norm(text)}`;
      if (seen.has(id) || out[key].length >= MAX_ITEMS) continue;
      seen.add(id);
      out[key].push({ text, speaker: seg.speaker ?? null, at: seg.at ?? null });
    }
  }
  const topics = [
    ...new Set((cards ?? []).map((c) => String(c.title ?? "").trim()).filter(Boolean)),
  ].slice(0, MAX_ITEMS);
  return { ...out, topics };
}

function fallbackSummary(ledger, segments) {
  const key = [ledger.decisions[0], ledger.commitments[0], ledger.requirements[0]]
    .filter(Boolean)
    .map((i) => i.text);
  if (key.length) return clip(`Key points: ${key.join("; ")}`, 400);
  if (ledger.topics.length) return clip(`Topics: ${ledger.topics.join(", ")}`, 400);
  const first = words(segments.map((s) => s.text).join(" "))
    .slice(0, 30)
    .join(" ");
  return first ? `${first}…` : "";
}

const LLM_PROMPT = `Read this meeting transcript and reply with JSON only, no prose:
{"summary": "<2 to 3 plain sentences: what the meeting was about and what came out of it; define each insider term in (round brackets) the first time>", "decisions": ["..."], "commitments": ["who does what, by when"], "requirements": ["what the client needs or wants"], "openIssues": ["unresolved questions"], "topics": ["..."]}
At most 8 short items per list. Use only what the transcript says; leave a list empty rather than guessing.
${NEWCOMER_RULE}`;

function parseLlmLedger(text) {
  const json = /\{[\s\S]*\}/.exec(String(text ?? ""));
  if (!json) return null;
  let p;
  try {
    p = JSON.parse(json[0]);
  } catch {
    return null;
  }
  const list = (v) =>
    Array.isArray(v)
      ? v
          .map((x) => String(x ?? "").trim())
          .filter(Boolean)
          .slice(0, MAX_ITEMS)
      : [];
  const items = (v) => list(v).map((text) => ({ text: clip(text, MAX_ITEM_CHARS) }));
  if (typeof p.summary !== "string" && !Array.isArray(p.decisions)) return null;
  return {
    summary: String(p.summary ?? "").trim(),
    decisions: items(p.decisions),
    commitments: items(p.commitments),
    requirements: items(p.requirements),
    openIssues: items(p.openIssues),
    topics: list(p.topics),
  };
}

// { title, segments: [{ speaker, text, at }], cards: [{ title }], summary?, llm?, log? } -> the ledger.
async function extractLedger({
  title = "",
  segments = [],
  cards = [],
  summary = "",
  llm = null,
  log = () => {},
} = {}) {
  const base = rulesLedger({ segments, cards });
  const transcript = segments.map((s) => `${s.speaker ?? "?"}: ${s.text}`).join("\n");
  let ledger = { ...base, summary: String(summary || "").trim() };
  if (llm && transcript.length >= MIN_LLM_TRANSCRIPT_CHARS) {
    try {
      const r = await llm({
        messages: [
          { role: "system", content: LLM_PROMPT },
          {
            role: "user",
            content: `Meeting: ${title}\n\n${transcript.slice(-MAX_LLM_TRANSCRIPT_CHARS)}`,
          },
        ],
      });
      const parsed = parseLlmLedger(r?.text);
      if (parsed)
        ledger = { ...parsed, topics: parsed.topics.length ? parsed.topics : base.topics };
      else log({ event: "ledger_llm_failed", error: "reply was not the expected JSON" });
    } catch (error) {
      log({ event: "ledger_llm_failed", error: String(error?.message ?? error).slice(0, 200) });
    }
  }
  if (!ledger.summary) ledger.summary = fallbackSummary(ledger, segments);
  return { title, ...ledger };
}

// Consecutive utterances grouped into windows of about `max` characters, each line "SPEAKER: text".
function windowSegments(segments = [], { max = 700 } = {}) {
  const out = [];
  let cur = null;
  const flush = () => {
    if (cur)
      out.push({
        ord: out.length,
        speaker: cur.speakers[0] ?? null,
        text: cur.parts.join(" "),
        startAt: cur.startAt,
        endAt: cur.endAt,
      });
    cur = null;
  };
  for (const s of segments) {
    const line = clip(`${s.speaker ?? "?"}: ${String(s.text ?? "").trim()}`, max);
    if (!String(s.text ?? "").trim()) continue;
    if (cur && cur.size + line.length + 1 > max) flush();
    cur ??= { parts: [], speakers: [], size: 0, startAt: s.at ?? null, endAt: s.at ?? null };
    cur.parts.push(line);
    cur.speakers.push(s.speaker ?? null);
    cur.size += line.length + 1;
    cur.endAt = s.at ?? cur.endAt;
  }
  flush();
  return out;
}

const MEMORY_CUES = [
  /\b(?:last|previous|prior|earlier|past)\s+(?:time|meetings?|calls?|sessions?|conversations?|discussions?)\b/i,
  /\b(?:agreed|decided|promised|discussed|said)\s+(?:earlier|before|previously)\b/i,
  /\bcommitments?\b|\bunresolved\b|\bopen\s+(?:issues?|items?|questions?)\b/i,
  /\b(?:did|have)\s+(?:we|they|the\s+client)\s+(?:already\s+)?(?:decide|agree|commit|promise|mention)\b/i,
];
// Memory costs tokens, so it is added only for a question that is about earlier meetings.
const needsMeetingMemory = (query) => MEMORY_CUES.some((re) => re.test(String(query ?? "")));

const day = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : "");
const list = (items, n) =>
  items
    .slice(0, n)
    .map((i) => clip(i.text, 140))
    .join("; ");

function formatMemoryBlock({ ledgers = [], excerpts = [], budget = 3500 } = {}) {
  if (!ledgers.length && !excerpts.length) return "";
  const head = "Past meetings (newest first; earlier sessions, not this call):";
  const sorted = [...ledgers].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  const excerptRoom = excerpts.length ? Math.floor(budget * 0.3) : 0;
  const ledgerRoom = budget - excerptRoom;

  const lines = [head];
  for (const l of sorted) {
    const entry = [
      `- ${day(l.startedAt)} "${clip(String(l.title ?? "Meeting"), 80)}": ${clip(String(l.summary ?? ""), 240)}`,
      l.decisions?.length ? `  Decisions: ${list(l.decisions, 4)}` : "",
      l.commitments?.length ? `  Commitments: ${list(l.commitments, 4)}` : "",
      l.requirements?.length ? `  Requirements: ${list(l.requirements, 4)}` : "",
      l.openIssues?.length ? `  Open: ${list(l.openIssues, 4)}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    if ([...lines, entry].join("\n").length > ledgerRoom) {
      if (lines.length === 1) lines.push(clip(entry, Math.max(0, ledgerRoom - head.length - 1)));
      break;
    }
    lines.push(entry);
  }
  if (excerpts.length) {
    lines.push("Relevant earlier excerpts:");
    for (const e of excerpts) {
      const next = `[${clip(String(e.title ?? "Meeting"), 60)} · ${day(e.startedAt)}] ${clip(String(e.text ?? ""), 300)}`;
      if ([...lines, next].join("\n").length > budget) break;
      lines.push(next);
    }
  }
  return lines.join("\n").slice(0, budget);
}

module.exports = {
  extractLedger,
  windowSegments,
  needsMeetingMemory,
  formatMemoryBlock,
  MAX_ITEMS,
};
