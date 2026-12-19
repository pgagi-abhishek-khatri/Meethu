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

// (dropUserPromises also drops that narration)
module.exports = { dropUserPromises };
