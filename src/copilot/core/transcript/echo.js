// Is the USER just saying out loud what a card on their screen already says? Pure, no model.
//
// The USER reads a card to the client in their own words ("so the kill switch cancels orders in under ten
// seconds"). That is not a new question or topic, so it never earns a card. Own words still share the card's
// content words and numbers, so the share of the USER's content words found in the card tells reading-aloud from
// something new. Numbers are compared apart (a changed number is a claim worth checking, see claimsToCheck).
const STOP = new Set(
  (
    "a an the is are was were be been being to of in on for and or it its this that these those we you i me my our " +
    "your their they he she him her do does did can could would should will shall may might must have has had not no " +
    "yes so just about with at by from as if then than also very really actually basically like okay ok right well " +
    "now here there what whats how which who when where why because but too more some any all one two"
  ).split(" ")
);
const SPOKEN_NUMBERS = {
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
  twenty: "20",
  thirty: "30",
  forty: "40",
  fifty: "50",
  hundred: "100",
};

const stem = (w) => w.replace(/(?:ing|ed|es|s)$/, "");
const norm = (text) =>
  String(text ?? "")
    .toLowerCase()
    .replace(/[*_`#>]/g, " ")
    .replace(/(\d),(\d{3})/g, "$1$2")
    .replace(/[^a-z0-9.%£$€ ]+/g, " ");

function numbersOf(text) {
  const out = new Set();
  for (const m of norm(text).matchAll(/\d+(?:\.\d+)?/g)) out.add(m[0]);
  for (const w of norm(text).split(/\s+/)) if (SPOKEN_NUMBERS[w]) out.add(SPOKEN_NUMBERS[w]);
  return out;
}

function contentWords(text) {
  const words = norm(text)
    .split(/\s+/)
    .map((w) => w.replace(/^[.%£$€]+|[.%£$€]+$/g, ""))
    .filter((w) => w.length > 2 && !STOP.has(w) && !/^\d/.test(w) && !SPOKEN_NUMBERS[w]);
  return new Set(words.map(stem));
}

// Share (0..1) of the USER's content words that the card also uses; null when there are too few words to tell.
function echoScore(userText, cardText) {
  const user = contentWords(userText);
  if (user.size < 3) return null;
  const card = contentWords(cardText);
  let hit = 0;
  for (const w of user) if (card.has(w)) hit++;
  return hit / user.size;
}

const ECHO_MIN = 0.5;

// The best match over the recent cards: { score, index } or null.
function echoesCard(userText, cards) {
  let best = null;
  cards.forEach((text, index) => {
    const score = echoScore(userText, text);
    if (score != null && (!best || score > best.score)) best = { score, index };
  });
  return best && best.score >= ECHO_MIN ? best : null;
}

// Facts in what the USER said that the card does not state: numbers the card lacks. Those are what is worth
// checking against the project; words alone never are (a rephrasing is not a claim).
function claimsToCheck(userText, cardText) {
  const have = numbersOf(cardText);
  return [...numbersOf(userText)].filter((n) => !have.has(n));
}

module.exports = { echoScore, echoesCard, claimsToCheck, ECHO_MIN };
