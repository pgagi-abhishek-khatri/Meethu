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
      if (/^(?:\s*\[S\d+(?:\s*[,;]\s*S?\d+)*\])+$/.test(x) && parts.length)
        parts[parts.length - 1] += ` ${x}`;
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
  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
}

function parseAnswer(text, { glance = false } = {}) {
  // SKIP is the whole reply, or (a small model that had already begun the card) a line of its own after the title.
  const skip =
    /^\s*SKIP\b:?[ \t]*(.*)/i.exec(String(text ?? "")) ??
    /\n[ \t>*-]*SKIP\**:[ \t]*(.*)/.exec(String(text ?? ""));
  // "SKIP: … Reconsidering, so I reply." and then a whole card: the card is its last word.
  const after = skip && String(text).slice(skip.index + skip[0].length);
  if (skip && !/\n[ \t]*TITLE:[^\n]+\n\s*\S/.test(after))
    return { skip: true, reason: skip[1].trim(), title: "", body: "", confidence: null };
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
  // The private first line of a live answer or a statement check, when no TITLE followed it (or none yet).
  if (!start) rest = rest.replace(/^(?:FACTS|CHECK):[^\n]*(?:\n|$)/i, "");
  // A model that echoes the prompt's shape name ("SAY: > …", "STEPS.") on the first body line: the name goes.
  rest = rest.replace(
    /^([ \t]*)(?:SAY|ASK|ANSWER|EXPLAIN|COMPARE|CORRECT|STEPS|POINTS)\b(?:[ \t]*[:.][ \t]*|[ \t]*$)/gm,
    "$1"
  );
  // NEED: deep(<what a closer read must find>): the card could not answer from what it was given. Parsed out of the
  // body, before CONFIDENCE: it may come after that line; a line still streaming ("NEED: dee", "NE") is hidden too.
  let need = null;
  const n = /(?:^|\n)[ \t]*\**NEED:\**[ \t]*([^\n]*)/i.exec(rest);
  if (n) {
    const d = /^deep\((.*)\)\s*$/i.exec(n[1].trim());
    if (d) need = { kind: "deep", reason: d[1].trim() };
    rest = rest.replace(n[0], "");
  }
  rest = rest.replace(/(?:^|\n)[ \t]*\**N(?:E(?:E(?:D:?)?)?)?\**[ \t]*$/i, "");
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
  if (glance) rest = glanceSplit(rest);
  // [S2] tags name the numbered passage a bullet rests on. They leave the text (the words are spoken aloud) and come
  // back per bullet, so the card can show where each point came from. A tag still streaming is hidden.
  // A '> ' line is shown as words to say: a private note never is one.
  rest = rest.replace(/^>[ \t]*(?=\**only for you\b)/gim, "- ");
  // A group tag ("[S1, S4]" or "[S1][S4]") counts as each of its passages.
  let bulletSources;
  rest = rest.replace(/[ \t]*\[F\d+(?:\s*[,;]\s*F?\d+)*\]\.?/g, ""); // feature ids of the code map, copied from the prompt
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
        return line
          .replace(TAG, "")
          .replace(/\s*\*\*\s*\*\*\.?/g, "")
          .trimEnd(); // "**[S1]**." leaves nothing behind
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
    if (bulletSources)
      bulletSources = bulletSources.slice(0, lines.slice(0, cut).filter(isPoint).length);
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

// A statement check (prompts/main.js STATEMENT_CHECK) opens with `CHECK: said "…" | files "…" | same thing and same period: yes |
// conflict`. It holds only
// when the verdict is a conflict and the words it quotes from the files are really in what the model was given.
// A correction that is not sure of itself corrects nothing ("that figure needs checking").
const UNSURE =
  /\b(?:needs? checking|not clear|unclear|do(?:es)? not (?:give|say|state|mention|cover))\b/i;
function conflictHolds(reply, given) {
  if (
    UNSURE.test(
      String(reply ?? "")
        .split("\n")
        .slice(1)
        .join("\n")
    )
  )
    return false;
  const m =
    /CHECK:[^\n]*?\|\s*files?:?\s*["“]?([^|\n]*?)["”]?\s*\|\s*same[^|\n]*:\s*yes\s*\|\s*\**\s*conflict\b/i.exec(
      String(reply ?? "")
    );
  if (!m) return false;
  const words = (t) =>
    String(t)
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  const quote = words(m[1].replace(/\[S\d+[^\]]*\]/g, "")); // the tag is ours, not the file's
  const have = new Set(words(given));
  return quote.length >= 2 && quote.filter((w) => have.has(w)).length / quote.length >= 0.9;
}

// The private FACTS line of a live answer ("dog = yes, open boats only; rain = unknown"): true when every part is unknown.
function nothingKnown(reply) {
  // The title is the answer in six words: "Quartz impact: I will check" is none, whatever facts were put under it.
  if (/^TITLE:[^\n]*\b(?:will|['’]ll) check\b/im.test(String(reply ?? ""))) return true;
  // A figure from the files in a line to say is worth showing ("not in the plan; extra work is $110 an hour [S1]").
  if (/^>[^\n]*\d[^\n]*\[S\d/m.test(String(reply ?? ""))) return false;
  const facts =
    /^\s*FACTS:[ \t]*([^\n]+)/i
      .exec(String(reply ?? ""))?.[1]
      .replace(/\[S\d+[^\]]*\]/g, "")
      .replace(/^asked\s*=[^;]*(?:;\s*|$)/i, "") ?? ""; // the question itself is no fact
  // "Not in the plan" answers "can we have it?".
  if (
    /\bnot (?:in|part of) (?:the |our )?(?:\w+ )?(?:plan|scope|contract|agreement|price|version|order)\b/i.test(
      facts
    )
  )
    return false;
  // A figure anywhere in it is a fact that bears on the question ("split = unknown; the whole channel grew 62%"), and so
  // is a part in plain words ("general physics: indoor light gives far less energy").
  if (/\d/.test(facts)) return false;
  const parts = facts.split(";").filter((p) => p.trim());
  return (
    parts.some((p) => p.includes("=")) &&
    parts.every((p) =>
      p.includes("=")
        ? /^\W*unknown\b/i.test(p.slice(p.indexOf("=") + 1))
        : /\b(?:unknown|nothing|none|no|not (?:stated|given|known|mentioned|covered|said|found|specified))\b/i.test(
            p
          )
    )
  );
}

module.exports = { nothingKnown, conflictHolds, parseAnswer, isPoint, glanceSplit };
