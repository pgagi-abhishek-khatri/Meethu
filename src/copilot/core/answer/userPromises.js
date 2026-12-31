// The fast model writes the USER's lines in first person and keeps inventing work for them: "I have read the full
// document", "I will inspect the code now", "I will share my feedback by tomorrow". The prompt forbids it; the model
// ignores it, so the lines are dropped here. "I will confirm <the number/date>" stays: it is the one honest promise.
const INVENTED_WORK =
  /\bI(?:\s+have(?:\s+not|n't)?\s+(?:read|reviewed|checked|finished|seen)|\s+went\s+through|(?:'ll|\s+will)\s+(?:review|inspect|look|check|share|send|tell|update|fix|smooth|adjust|look)|\s+can\s+(?:fix|adjust|smooth|inspect)|\s+can(?:'t|not)\s+(?:see|find|reproduce)|\s+am\s+(?:checking|reviewing|looking))\b|\bLet\s+me\s+(?:see|check|look|review|find)\b|\bWe\s+are\s+(?:checking|looking|reviewing)\b/i;
const CONFIRM = /\bI(?:'ll|\s+will)\s+confirm\b/i;

// Narration instead of a card line: the model names the shape it picked ("ASK, since…", "EXPLAIN shape is wrong
// here") or describes the call ("The other side is listing the plans", "The USER should ask…"). Quote lines ('> ')
// are the USER's words and are never narration.
const NARRATION =
  /^\s*(?:[-*•]\s+)?(?:(?:ASK|SAY|ANSWER|EXPLAIN|COMPARE|CORRECT|STEPS|POINTS)\b(?:\s+(?:lines?|shape)\b|\s*[,:.]|\s+(?:since|fits|is|for when))|(?:The\s+(?:USER|other\s+side)|OTHER-\d+|USER)\s+(?:is|are|will|has|have|should|asked|wants|just|needs)\b|Use\s+(?:ANSWER|SAY|ASK|EXPLAIN)\b|The\s+moment\b|This\s+is\s+an\s+overview\b|Actually\b)/;

const isPoint = (l) => !!l.trim() && !/^\s*\|/.test(l);
const promises = (l) => (INVENTED_WORK.test(l) && !CONFIRM.test(l)) || NARRATION.test(l);

// "The passages don't say which…": true, and useless to the USER mid-call. The prompt forbids it; a small model still
// opens with it.
// Only when the paper itself is the subject ("the notes do not say", "our files only cover") or the place looked in
// ("not in our documents"). "No photos or files on requests" and "not in any release" are about the product.
const PAPER = "(?:passages?|files?|notes?|docs|documents?|press release|briefing)";
const FILE_TALK = new RegExp(
  `\\b(?:the|our|these|project)\\s+(?:[\\p{L}’']+\\s+){0,2}?${PAPER}\\s+(?:(?:we|I)\\s+have\\s+|here\\s+)?` +
    "(?:(?:do|does|did|is|are)?\\s*(?:not|n't|never|only)\\b|(?:gives?|says?|covers?|shows?|mentions?|lists?|states?)\\s+(?:nothing|no|only)\\b)" +
    `|\\b(?:not|nothing|n't)\\b[^.!?]*\\bin (?:the|our|these) (?:project )?${PAPER}\\b`,
  "iu"
);
// "The briefing says it gives parents more clarity": the fact is worth saying, naming the paper is not.
const ATTRIBUTION =
  /\b(?:the |our )?(?:[\p{L}’']+ ){0,2}(?:passages?|files?|notes?|docs|documents?|(?:press )?release|briefing) (?:says?|states?|shows?|gives?|mentions?) (?:that )?(?!no\b|not\b|nothing\b|only\b)/giu;
// The card without those lines; "" when it had nothing else to say.
function dropFileTalk(text) {
  const body = String(text ?? "").replace(ATTRIBUTION, "");
  const lines = body.split("\n");
  const kept = lines.filter((l) => !(isPoint(l) && FILE_TALK.test(l.replace(/n[’']t\b/g, " n't"))));
  if (kept.length === lines.length) return body;
  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// The body without lines that promise or claim work for the USER. Empty string when nothing is left.
function dropUserPromises(body) {
  const lines = String(body ?? "").split("\n");
  const kept = lines.filter((l) => !(isPoint(l) && promises(l)));
  if (kept.length === lines.length) return body;
  return kept
    .join("\n")
    .replace(/(?:^|\n)(?:[ \t]*>[ \t]*\n)+/g, "\n") // a quote marker left alone
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// "I will check whether names are masked too and tell you today": said aloud it is a promise nobody made, but dropping it
// hid from the USER that a part of the question is still open (44 of 142 replies). It becomes one private line instead,
// and whatever else its line says stays.
const WILL_CHECK = /\b(?:I|we)(?:[’']ll|\s+will)\s+(?:check|confirm|find\s+out)\b/i;
const CHECK_CLAUSE = new RegExp(
  `(?:^|,?\\s+(?:so|and|but)\\s+)(?:\\*\\*[^*]+\\*\\*:?\\s*)?(?=${WILL_CHECK.source})`,
  "i"
);
const PROMISED = /,?\s*(?:and|then)\s+(?:I\s+will\s+)?(?:tell|let|send|give|get|come|answer)\b.*$/i;
function noteUnconfirmed(body) {
  const open = [];
  const kept = String(body ?? "")
    .split("\n")
    .flatMap((line) => {
      if (!isPoint(line) || /only for you/i.test(line) || !WILL_CHECK.test(line)) return [line];
      const [, head, said] = /^(\s*(?:[-*•>]\s+)?(?:\*\*[^*]+\*\*:?\s*)?)(.*)$/.exec(line);
      const rest = said
        .split(/(?<=[.!?])\s+/)
        .map((sentence) => {
          if (!WILL_CHECK.test(sentence)) return sentence;
          const thing = sentence
            .slice(WILL_CHECK.exec(sentence).index)
            .replace(WILL_CHECK, "")
            .replace(PROMISED, "")
            .replace(/^\s*with \S+ (?=whether\b|if\b)|\s+with the team\b/gi, "")
            .replace(/[\s.!]+$/, "")
            .replace(/\byour\b/gi, "their") // the note is for the USER: "you" was the other side
            .replace(/\byou\b/gi, "they")
            .trim();
          if (thing.length > 7 && !/\bwith they\b/i.test(thing)) open.push(thing);
          const at = CHECK_CLAUSE.exec(sentence);
          const before = at ? sentence.slice(0, at.index).trim() : "";
          return before && `${before}.`;
        })
        .filter(Boolean)
        .join(" ");
      return rest ? [head + rest] : [];
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!kept || !open.length) return kept;
  return `${kept}\n\n- **Not confirmed:** ${open.slice(0, 2).join("; ")}`;
}

// Every line only says "I don't have that, I'll check". Fine from a Help press; unasked it is a card about nothing.
// A year ("One-time items for 2020") is part of the question, not a fact.
const EMPTY_LINE =
  /\bto confirm\b|\bI (?:don[’']?t|do not) (?:have|know)\b|\b(?:I(?:[’']ll| will)|will) (?:check|confirm)\b/i;
function saysNothing(body) {
  const points = String(body ?? "")
    .split("\n")
    .filter(isPoint);
  return (
    points.length > 0 &&
    points.every(
      (l) =>
        // sentence by sentence: "The masking covers emails and phones. I will check names." does say something
        l.split(/(?<=[.!?])\s+/).every((x) => EMPTY_LINE.test(x)) &&
        !/\d/.test(l.replace(/\b(?:19|20)\d\d\b/g, ""))
    )
  );
}

// The prompt keeps the USER's limit in the "Only for you" line; a small model still says it aloud as well ("anything
// below 36 thousand needs sign-off"). The clause that gives that figure away as a limit goes, the rest stays.
const LIMIT =
  /\b(?:below|under|less than|lower|floor|lowest|minimum|at most|maximum|sign[- ]?off|approv(?:e|es|al|ed))\b/i;
const figures = (text) =>
  [...String(text).matchAll(/(\d[\d,.]*)\s*(k\b|thousand|million)?/gi)].map(
    ([, n, unit]) => Number(n.replace(/,|\.$/g, "")) * (!unit ? 1 : /^m/i.test(unit) ? 1e6 : 1e3)
  );
function hideLimits(body) {
  const lines = String(body ?? "").split("\n");
  const own = new Set(lines.filter((l) => /only for you/i.test(l)).flatMap(figures));
  if (!own.size) return body;
  return lines
    .map((line) => {
      if (!/^\s*>/.test(line)) return line;
      const said = line.split(/(?<=[;.!?])\s+/);
      const kept = said.filter((c) => !(LIMIT.test(c) && figures(c).some((n) => own.has(n))));
      return kept.length === said.length ? line : kept.join(" ").replace(/;$/, ".");
    })
    .filter((line) => !/^\s*(?:>\s*)?$/.test(line) || line === "")
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// (dropUserPromises also drops that narration)
module.exports = { dropUserPromises, dropFileTalk, hideLimits, noteUnconfirmed, saysNothing };
