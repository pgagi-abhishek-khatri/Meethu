// Splits the model's reply (TITLE / body / CONFIDENCE, see prompts/main.js) into card parts.
// Tolerant: works on a half-streamed reply, and a reply that ignored the format becomes a plain body.
const MAX_BULLETS = 9;
// The body's shapes (bullets, numbered steps, '> ' lines to say, table rows, plain sentences): every non-empty line
// but a table's |---| separator is one "point", and source tags come back per point in this order.
const isSeparator = (l) => /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(l) && l.includes("|");
const isPoint = (l) => !!l.trim() && !isSeparator(l);
const LIST_ITEM = /^\s*(?:[-*•]|\d+[.)]|>)\s/;

// Backstop for the glance cards: a model that writes a paragraph anyway gets it cut into one sentence per line
// (a '> ' line stays a quote, plain prose becomes bullets), at most GLANCE_LINES lines. Idempotent, so it is safe on
// a half-streamed reply. Tables, numbered steps, headings and code are left alone.
const GLANCE_LINES = 5;
const GLANCE_WORDS = 16;
const SENTENCE_END = /(?<=[.!?…])(?:\s*\[S\d+(?:\s*[,;]\s*S?\d+)*\])*\s+(?=\S)/;
function glanceSplit(body) {
  if (body.includes("```")) return body;
  const out = [];
  for (const line of body.split("\n")) {
    const m = /^(\s*)(?:([-*•]|>)\s+)?(.*)$/.exec(line);
    const mark = m[2];
    if (!line.trim() || /^\s*(?:\d+[.)]|#|\|)/.test(line)) {
      out.push(line);
      continue;
    }
    if (!/[\p{L}\p{N}]/u.test(m[3].replace(/\[S[\d,\sS]*\]/g, ""))) continue; // "> ." is no point
    const words = m[3].split(/\s+/).length;
    // a tag-only piece ("[S1]") belongs to the sentence before it; a piece with no letters or digits is dropped
    const parts = [];
    for (const x of m[3].split(SENTENCE_END).filter(Boolean)) {
      if (/^(?:\s*\[S\d+(?:\s*[,;]\s*S?\d+)*\])+$/.test(x) && parts.length) parts[parts.length - 1] += ` ${x}`;
      else if (/[\p{L}\p{N}]/u.test(x.replace(/\[S[\d,\sS]*\]/g, ""))) parts.push(x);
    }
    if (words <= GLANCE_WORDS || parts.length < 2) {
      out.push(line);
      continue;
    }
    const prefix = mark ?? "-";
    parts.forEach((x, i) => {
      if (prefix === ">" && i) out.push("");
      out.push(`${prefix} ${x}`);
    });
  }
  // keep the first GLANCE_LINES point lines
  let n = 0;
  const kept = [];
  for (const l of out) {
    if (l.trim() && !/^\s*\|/.test(l) && ++n > GLANCE_LINES) break;
    kept.push(l);
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

function parseAnswer(text, { glance = false } = {}) {
  const skip = /^\s*SKIP\b:?[ \t]*(.*)/i.exec(String(text ?? ""));
  if (skip) return { skip: true, reason: skip[1].trim(), title: "", body: "", confidence: null };
  let rest = String(text ?? "").replace(/^\s+/, "");
  // A model that searched the web first often narrates ("Let me search…") before the card: the card starts at TITLE.
  // The narration can also run straight into it on the same line ("…for context.TITLE: …").
  const start = /(?:^|\n)[ \t]*TITLE:/i.exec(rest) ?? /[.!?…][ \t]*TITLE:/.exec(rest);
  if (start) rest = rest.slice(start.index + start[0].search(/title:/i)).replace(/^\s+/, "");
  let title = "";
  const t = /^TITLE:[ \t]*(.*)(?:\r?\n|$)/i.exec(rest);
  if (t) {
    title = t[1]
      .split(/TITLE:/i)
      .pop()
      .trim(); // narration glued before a second TITLE:
    rest = rest.slice(t[0].length);
  }
  // A model that echoes the prompt's shape name ("SAY: > …", "STEPS.") on the first body line: the name goes.
  rest = rest.replace(/^([ \t]*)(?:SAY|ASK|ANSWER|EXPLAIN|COMPARE|CORRECT|STEPS|POINTS)\b(?:[ \t]*[:.][ \t]*|[ \t]*$)/gm, "$1");
  let confidence = null;
  // Confidence comes right after the title (so a low one can stop the card early); an older trailing line still parses.
  const head = /^[ \t]*\**CONFIDENCE:?\**[ \t]*(high|medium|low)\b[^\n]*(?:\r?\n|$)/i.exec(rest);
  if (head) {
    confidence = head[1].toLowerCase();
    rest = rest.slice(head[0].length);
  }
  // "CONFIDENCE: hi" still streaming: not body text.
  if (!confidence && /^[ \t]*\**CONFIDENCE:?\**[ \t]*[a-z]*$/i.test(rest)) rest = "";
  const c = confidence
    ? null
    : /(?:^|\n)[ \t]*\**CONFIDENCE:?\**[ \t]*(high|medium|low)\b[^\n]*\s*$/i.exec(rest);
  if (!confidence && c) {
    confidence = c[1].toLowerCase();
    rest = rest.slice(0, c.index);
  } else if (!confidence) {
    // A streamed reply may end mid-way through the CONFIDENCE line: do not flash it in the body.
    rest = rest.replace(
      /(?:^|\n)[ \t]*\**C(?:O(?:N(?:F(?:I(?:D(?:E(?:N(?:C(?:E:?)?)?)?)?)?)?)?)?)?\**[ \t]*$/i,
      ""
    );
  }
  // FOLLOWUPS: a | b  (a partial one still streaming is hidden, never shown in the body)
  let followups = [];
  const f = /(?:^|\n)[ \t]*\**FOLLOW-?UPS?:\**[ \t]*([^\n]*)/i.exec(rest);
  if (f) {
    followups = f[1]
      .split("|")
      .map((q) => q.trim().replace(/^[-•]\s*/, ""))
      .filter((q) => q.length > 3)
      .slice(0, 2);
    rest = rest.replace(f[0], "");
  }
  rest = rest.replace(
    /(?:^|\n)[ \t]*\**F(?:O(?:L(?:L(?:O(?:W(?:-?(?:U(?:P(?:S?)?)?)?)?)?)?)?)?)?\**[ \t]*$/i,
    ""
  );
  // GAPS: a | b  (gap_questions cards; same tolerance as FOLLOWUPS)
  let gaps = [];
  const g = /(?:^|\n)[ \t]*\**GAPS?:\**[ \t]*([^\n]*)/i.exec(rest);
  if (g) {
    gaps = g[1]
      .split("|")
      .map((q) => q.trim().replace(/^[-•]\s*/, ""))
      .filter((q) => q.length > 3)
      .slice(0, 2);
    rest = rest.replace(g[0], "");
  }
  rest = rest.replace(/(?:^|\n)[ \t]*\**G(?:A(?:P(?:S)?)?)?\**[ \t]*$/i, "");
  // NEED: deep(<what a closer read must find>): the card could not answer from what it was given. Parsed out of the
  // body; a line still streaming ("NEED: dee", "NE") is hidden too.
  let need = null;
  const n = /(?:^|\n)[ \t]*\**NEED:\**[ \t]*([^\n]*)/i.exec(rest);
  if (n) {
    const d = /^deep\((.*)\)\s*$/i.exec(n[1].trim());
    if (d) need = { kind: "deep", reason: d[1].trim() };
    rest = rest.replace(n[0], "");
  }
  rest = rest.replace(/(?:^|\n)[ \t]*\**N(?:E(?:E(?:D:?)?)?)?\**[ \t]*$/i, "");
  if (glance) rest = glanceSplit(rest);
  // [S2] tags name the numbered passage a bullet rests on. They leave the text (the words are spoken aloud) and come
  // back per bullet, so the card can show where each point came from. A tag still streaming is hidden.
  // A group tag ("[S1, S4]" or "[S1][S4]") counts as each of its passages.
  let bulletSources;
  const TAG = /\s*\[S\d+(?:\s*[,;]\s*S?\d+)*\]/g;
  const ids = (line) =>
    [...line.matchAll(/\[(S\d+(?:\s*[,;]\s*S?\d+)*)\]/g)].flatMap((m) =>
      m[1].split(/\s*[,;]\s*/).map((t) => (t.startsWith("S") ? t : `S${t}`))
    );
  if (TAG.test(rest)) {
    bulletSources = [];
    rest = rest
      .split("\n")
      .map((line) => {
        if (!isPoint(line)) return line;
        bulletSources.push(ids(line));
        return line.replace(TAG, "").trimEnd();
      })
      .join("\n");
  }
  rest = rest.replace(/[ \t]*\[S?[\d,\sS]*$/, "");
  // A model that starts looping ("- We can …" forty times) is cut at MAX_BULLETS items: no card needs more.
  let seen = 0;
  const lines = rest.split("\n");
  const cut = lines.findIndex((l) => LIST_ITEM.test(l) && ++seen > MAX_BULLETS);
  if (cut >= 0) {
    rest = lines.slice(0, cut).join("\n");
    if (bulletSources) bulletSources = bulletSources.slice(0, lines.slice(0, cut).filter(isPoint).length);
  }
  return {
    title,
    body: rest.trim(),
    confidence,
    followups: [],
    gaps: [],
    ...(need ? { need } : {}),
    ...(bulletSources ? { bulletSources } : {}),
  };
}

module.exports = { parseAnswer, isPoint, glanceSplit };
