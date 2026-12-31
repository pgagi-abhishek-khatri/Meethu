// What a line of speech says about the turn it belongs to. Pure.
//
// looksUnfinished: the speaker paused mid-thought ("…what are the.", "…changes I expected from the.", "you know,").
//   The recogniser closes a segment at every pause and often puts a period on it, so punctuation alone cannot tell;
//   the last word can: a sentence does not end on "the", "from", "and", "that" or "you know".
// isHoldingReply: someone buying time or acknowledging ("okay, I'm checking", "let me see", "one sec"). It answers
//   nothing and asks nothing, so it never starts a card and never counts as a change to the question on the table.

const TRAILING = new Set(
  (
    "the a an and or but so because if that which who whom whose what when where how why than then to of from " +
    "for with without about into onto in on at by as like is are was were be been being am will would can could " +
    "should shall may might must do does did have has had my our your their his her its this these those we i " +
    "you they he she it there some any every each more most also just only very really maybe kind sort um uh er " +
    "erm whether while until unless although though since after before between per via " +
    "कि और या तो लेकिन मगर क्योंकि अगर जो जब का की के को से में पर मतलब"
  ).split(" ")
);
const TRAILING_PHRASE =
  /(?:you know|i mean|sort of|kind of|let's say|we can say|i was thinking|like the)$/i;

function lastWords(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[.?!…।,;:"'”’)\]-]+\s*$/g, "")
    .trim();
}

function looksUnfinished(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return false;
  if (/\?\s*["')\]]*$/.test(raw)) return false; // a question mark hands the turn over
  if (/(?:,|…|\.\.\.|-|—)\s*$/.test(raw)) return true; // trailing comma, ellipsis or dash
  const tail = lastWords(raw);
  if (TRAILING_PHRASE.test(tail)) return true;
  const word = tail.split(/\s+/).at(-1) ?? "";
  return TRAILING.has(word);
}

const HOLDING = [
  /\b(?:let me|lemme|i(?:'ll| will)|i(?:'m| am)(?: just)?(?: going to| gonna)?)\s+(?:quickly\s+)?(?:check|see|look|find|pull|get back|confirm|verify)\b/i,
  /\bi(?:'m| am)\s+(?:just\s+)?(?:checking|looking|searching|pulling|opening|finding)\b/i,
  /\b(?:give me|gimme|just|wait|one|hold on)\s*(?:a|one)?\s*(?:sec|second|moment|minute|min)\b/i,
  /(?:एक|1) (?:मिनट|सेकंड)|(?:देख|चेक कर|check कर|बता)(?:ता| लेता| देता) हूँ/i,
  /^(?:hold on|one moment|bear with me|just a moment|give me a sec)\b/i,
];
const ACK =
  /^(?:yeah|yes|yep|okay|ok|right|sure|alright|got it|understood|noted|i see|mm+|hmm+|uh-huh|mhm|fine|cool|great|perfect|makes sense|that makes sense|sounds good|sure thing|हाँ|हां|जी|अच्छा|ठीक है|ठीक|सही है)(?:[\s,.!।]+(?:yeah|yes|okay|ok|right|sure|got it|understood|noted|so|and|that's fair|thanks|thank you|makes sense|that makes sense|sounds good|fair enough|no problem|हाँ|जी|अच्छा|ठीक है))*[\s.,!।]*$/i;

// Short, no question, and only acknowledging or stalling.
function isHoldingReply(text) {
  const t = String(text ?? "").trim();
  if (!t || t.includes("?")) return false;
  const words = t.split(/\s+/).length;
  if (words > 12) return false;
  if (ACK.test(t)) return true;
  // "Okay, I'm checking." / "Sure, let me look into that." : the stalling part with at most a few words around it.
  return HOLDING.some((re) => re.test(t)) && words <= 9;
}

// "Actually we are not very sure, we would need your input on this": words, but no answer. A question met with this is
// still open.
const UNSURE =
  /\b(?:not (?:\w+ )?sure|no idea|(?:do not|don['’]t) (?:really |exactly |actually )?(?:know|remember)|(?:need|have) to check)\b/i;
const isUnsure = (text) => UNSURE.test(String(text ?? ""));

// "Sorry, I mean the gross margin", "no, not the US book, the London one": the speaker fixes what they just asked.
// Only a hint that a redo may be wanted: D1 must still say the new words fix the earlier question.
const CORRECTION =
  /^(?:sorry|no|wait|actually|rather|correction)\b|\b(?:i mean|i meant|what i meant|let me rephrase|i should (?:have )?said|i should say|not the [a-z]+,? the)\b/i;
const isCorrection = (text) => CORRECTION.test(String(text ?? "").trim());

module.exports = { looksUnfinished, isHoldingReply, isUnsure, isCorrection };
