// Cheap, model-free checks on a line from another speaker: was it put to the USER? Used by Help ("cover me") and
// Guard mode's pre-filter (a line that fails every test never costs a decider call). Pure.
const { realQuestion, tagQuestion, hindiQuestion } = require("./utterances");
const { statesFigure } = require("../answer/checkable");

// Plain Levenshtein, enough for a name: Soniox spells names freely ("Abshak" for Abhishek).
function distance(a, b) {
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++)
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

const parseNames = (names) =>
  (Array.isArray(names) ? names : String(names ?? "").split(","))
    .map((n) => n.trim().toLowerCase())
    .filter((n) => n.length >= 3);

// Sound-alike fold for names: speech engines swap b/v and drop or add an h ("Avishak" for Abhishek).
const fold = (w) => w[0] + w.slice(1).replace(/h/g, "").replace(/v/g, "b");

// One edit allowed per 5 letters of the name (so "abhi" must match exactly, "abhishek" allows 1).
function mentionsName(text, names) {
  const list = parseNames(names);
  if (!list.length) return false;
  const words = String(text ?? "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  return words.some((w) =>
    list.some(
      (n) =>
        w === n ||
        (w.length >= 5 &&
          (distance(w, n) <= Math.floor(n.length / 5) ||
            distance(fold(w), fold(n)) <= Math.floor(n.length / 5)))
    )
  );
}

const SECOND_PERSON = /\b(?:you|your|yours|can you|could you|do you|would you|will you|are you)\b/i;
const OPENER =
  /(?:^|[.!?]\s+)(?:(?:so|and|but|okay|ok)\s+)*(?:why|what|how|when|where|which|who|can|could|do|does|did|is|are|will|won't|would|should|shouldn't|isn't|aren't)\b/i;

// A question somebody passes on or asks as a statement: "the union rep asked me if we will be watching them", "I need to
// know how long it takes", "walk us through the pricing", or one the recogniser ended with a period ("…how does that
// protect children."). Broad on purpose: the decider's `waiting` says whether the USER has to answer.
const INDIRECT =
  /\b(?:(?:asked|asking|asks) (?:me |us )?(?:if|whether|about|how|when|what|why)|(?:wonder(?:ing)?|(?:want|need|like|love)(?:ed)? to (?:know|understand|hear)|curious|not (?:sure|clear)|no idea) (?:if|whether|how|what|when|where|why|about|more)|(?:i|we)(?:'d| would) (?:want|need|like|love|expect)|(?:how|what|why|when|where|which|who) (?:do|does|did|is|are|can|could|would|will|should|about)|tell (?:me|us) (?:how|what|when|why|about|more|a bit)|(?:walk|talk|take) (?:me|us) through|(?:my|our|one|next|other|another|first|last) question)\b/i;

// No question mark, and still the USER's move: an offer or a price ("if you sign for three years I can do 4,500"), or
// something missing ("that was supposed to be in this milestone, right? I didn't see it"). `waiting` decides, as above.
const PUT_TO_USER =
  /\bif you (?:sign|commit|pay|order|extend|agree)\b|\b(?:best|lowest|most|least) (?:that )?(?:i|we) can (?:do|offer|give)\b|\b(?:new|final|total|renewal) price (?:is|would be|will be)\b|\b(?:i|we) (?:can|could) (?:do|offer) (?:it|you|this|that) (?:for|at)\b|\b(?:was|were) supposed to\b|\bshould have been\b|\byou (?:promised|told (?:me|us))\b/i;

// A wish for the USER's product or work ("I want only wrong passwords to count", "people want to put a photo on it"):
// said as a statement, still waiting for a yes, a no or a how.
const WISH =
  /\b(?:i|we|they|people|everyone|(?:our |the |my )?(?:users|customers|clients|staff|team|boss))(?:'d| would| do| just| really| also| all| only)* (?:want|like|love|prefer|expect)s? (?:it |this |that |them |you |only |a |an |the |to |no )/i;

// Their own terms, put against ours ("We normally do thirty", "We don't allow that", "That doesn't work for us").
const THEIR_TERMS =
  /\b(?:we|our (?:company|policy|lawyers?|legal|bank|board|procurement|finance)) (?:(?:normally|usually|always|typically|only|never) (?:do|does|allow|accept|sign|pay|use|agree|work|ask)|(?:do not|don['’]t|does not|doesn['’]t|can['’]t|cannot|can not|won['’]t) (?:allow|accept|sign|pay|agree))s?\b|\b(?:doesn['’]t|does not|won['’]t|will not) work for us\b/i;

// A belief about the USER's side, said for them to confirm or put right ("I assume that's for all our staff", "I thought we
// had an hour in the contract", "we were told it is included"). Not "I thought so".
const ASSUMES =
  /\b(?:i|we) (?:just |had |always |kind of )?(?:assum(?:e|ed)|presum(?:e|ed)|take it|thought|understood|(?:was|were) (?:told|under the impression))\b(?! (?:so|about)\b)/i;
// A tag on a statement ("…, right?") is mostly a habit of speech, but on a figure, a date or "you" it asks for a yes:
// "January 22 is certain, right?", "it took you a while to answer, no?", "22 January को पक्का live है ना?".
const wantsYes = (text) =>
  tagQuestion(text).some(
    (s) =>
      s.split(/\s+/).length >= 5 &&
      (statesFigure(s) || SECOND_PERSON.test(s) || /\p{Script=Devanagari}/u.test(s))
  );

// "Names?", "And French?", "Is that good?": too short for realQuestion, still a question. Not "Really?" or "Okay?".
const SHORT_QUESTION =
  /(?:^|[.!?]\s+)(?:(?:and|so|but|or)\s+)?(?!(?:really|yeah|yes|yep|no|nope|okay|ok|right|huh|sorry|what|hello|hi|hey|h+m+|m+|uh|um|oh|ah|seriously|pardon|alright|correct|good|anyone|and|so|but|or)\b[^.!?]*\?)[\p{L}\p{N}][^.!?,]{2,30}\?/iu;

const words = (t) =>
  String(t ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
const questionLike = (text) =>
  realQuestion(text) ||
  hindiQuestion(text) ||
  SHORT_QUESTION.test(String(text ?? "")) ||
  INDIRECT.test(String(text ?? "")) ||
  (OPENER.test(String(text ?? "")) && words(text) >= 4);

// Strict: it names the USER, or speaks to "you" in a question. No model needed.
const isAddressed = (text, names) =>
  mentionsName(text, names) || (SECOND_PERSON.test(String(text ?? "")) && questionLike(text));

// "Can you show that screen?" asks the USER to do something on screen, not to answer: no help card fits it.
const ACTION_REQUEST =
  /^\W*(?:\w+,?\s+){0,2}?(?:can|could|would|will) you (?:please |just )?(?:show|share|scroll|open|go (?:back|to)|click|zoom|move|switch|stop sharing|present|pull up)\b/i;
const ASKS_FOR_INFO = /\b(?:what|why|how|when|which|where|who)\b/i;
const actionRequest = (text) =>
  ACTION_REQUEST.test(String(text ?? "")) && !ASKS_FOR_INFO.test(String(text ?? ""));

// "I can't hear you, what are you saying?", "Can you hear us? Share your screen.": about running the call. Short lines
// only, a real question often follows in the same breath.
const CALL_CHECK =
  /\b(?:(?:can|can['’]t|cannot) (?:you )?hear (?:me|us|you)|(?:on|un)[- ]?mute|am i audible|see my screen|share your (?:screen|scene))\b/i;
const callCheck = (text) => CALL_CHECK.test(String(text ?? "")) && words(text) <= 14;

// Broad: anything that is addressed or reads as a question or challenge. The decider decides the rest.
const isCandidate = (text, names) =>
  !actionRequest(text) &&
  !callCheck(text) &&
  (isAddressed(text, names) ||
    questionLike(text) ||
    PUT_TO_USER.test(String(text ?? "")) ||
    WISH.test(String(text ?? "")) ||
    THEIR_TERMS.test(String(text ?? "")) ||
    ASSUMES.test(String(text ?? "")) ||
    wantsYes(text));

// The USER speaks TO the copilot: "Copilot, what…", "hey copilot …", "so, Copilot, …". Not a sentence ABOUT a
// copilot ("rather than ask the Copilot, we can name it…", "the copilot is slow"), which is a meeting about the
// product, not a request.
const CALLS_COPILOT =
  /(?:^|[,.!?;:]|\b(?:hey|hi|ok|okay|yo|so)\b)\s*co-?pilot\b(?!\s+(?:is|was|has|had|does|did|will|would|should|can|could|needs?|feature|button|option|window|panel)\b)/i;
const callsCopilot = (text) => CALLS_COPILOT.test(String(text ?? "").trim());

module.exports = {
  distance,
  mentionsName,
  isAddressed,
  isCandidate,
  questionLike,
  actionRequest,
  callsCopilot,
};
