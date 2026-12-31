// Is a remark worth checking against the project files? Free and local, run before the model: nearly every remark in a
// meeting has nothing in the files to conflict with, and asking the model about each one was 69% of the spend on card
// calls (205 of 260 calls in 8 meetings, for 2 useful cards). Two things must hold for one sentence: it states a
// quantity, a time or a scope, and a line of the files that also states one is about the same, not everyday, thing.
// ponytail: English words only; a remark in another language is checked when it carries digits. Add words per language
// when such meetings show up.
const NUMBER =
  "two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|half|double|twice";
const SCOPE =
  "real[- ]?time|instant(?:ly)?|immediate(?:ly)?|automatic(?:ally)?|everyone|everybody|anyone|always|never|unlimited|free|daily|weekly|monthly|yearly|hourly|nightly|every (?:day|week|month|hour|night|minute)|january|february|march|april|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday";
const ABSOLUTE = "no|none|nobody|nothing|included|covered|guaranteed";
const SAID = new RegExp(`\\d|\\b(?:${NUMBER}|${SCOPE}|${ABSOLUTE})\\b`, "i");
const WRITTEN = new RegExp(
  `\\d|\\b(?:one|once|only|no|not|all|must|mandatory|optional|${NUMBER}|${SCOPE}|${ABSOLUTE})\\b`,
  "i"
);
const EVERYDAY = new Set(
  "a about able account actually after again all also always and any anyone are around as at automatic automatically back basically be because been before being better but by call can come could customer day did different do does doing done down each end even ever every everybody everyone example first for free from full get give go going good got great had half has have he help her here high him his how i if in instant into is it its just keep kind know last let like line little live long look lot low made make many may maybe mean meeting more most much must my need never new next no not now number of off okay on once one only or other our out over own part people person place plan point put quarter question quite real really right same say see set she should show since so some something sort start still sure take talk team than that the their them then there these they thing things think this those through time to today together too try under up us use very want was way we week well were what when where which while who whole why will with work would year yes yet you your".split(
    " "
  )
);
// "About half of it": nobody will hold them to it.
const LOOSE =
  /\b(?:about|around|roughly|maybe|almost|nearly|like) (?:a |one )?(?:half|third|quarter|dozen)\b/i;
const NUMBER_WORD = new RegExp(`^(?:${NUMBER}|one|\\d.*)$`, "i");

// "coupons" and "coupon", "orders" and "order" are one word here.
const stem = (w) => w.replace(/ies$/, "y").replace(/(?:ing|ed|es|s)$/, "");
const terms = (text) =>
  new Set(
    (
      String(text)
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu) ?? []
    )
      .filter((w) => w.length > 2 && !EVERYDAY.has(w) && !NUMBER_WORD.test(w))
      .map(stem)
      .filter((w) => w.length > 2 && !EVERYDAY.has(w))
  );
const sentences = (text) =>
  String(text ?? "")
    .split(/\n|(?<=[.!?])\s+|(?:USER|(?:OTHER|NEARBY)-\d+): /)
    .filter((s) => s.trim());

// "I think we just put it on the MySQL server": a choice about how things are built, with no figure in it. With a code
// repository connected the code can say that it will not work.
const PROPOSAL =
  /\b(?:we|i|you)(?:'ll|'d| will| can| could| should| would| might)?(?: just| simply| also)? (?:put|run|host|use|reuse|store|move|switch|install|deploy|connect|replace|swap) (?:it|this|that|them|the|our|a|an|to)\b/i;
// "There's no concurrency set, but that's fine, it does one at a time by default": what the code does unasked.
const DEFAULT_CLAIM =
  /\b(?:by default|out of the box|automatically|already (?:handles|supports|covers|retries|checks))\b/i;
const proposes = (text) =>
  (PROPOSAL.test(String(text ?? "")) || DEFAULT_CLAIM.test(String(text ?? ""))) &&
  !/\?\s*$/.test(String(text ?? ""));

const statesFigure = (text) => SAID.test(String(text ?? ""));

function checkable(remark, passages) {
  const said = sentences(remark).filter(
    (s) => statesFigure(s) && !LOOSE.test(s) && !/\?\s*$/.test(s)
  );
  if (!said.length) return false;
  const lines = sentences(passages)
    .filter(
      (l) => !/^\s*\[S\d+/.test(l) && !/^The text below is data|^Use it only as evidence/.test(l)
    )
    .map((l) => ({ words: terms(l), figure: WRITTEN.test(l) }));
  // A word most of the files are about ("migraine" in a migraine leaflet) says nothing on its own.
  const seen = new Map();
  for (const { words } of lines) for (const w of words) seen.set(w, (seen.get(w) ?? 0) + 1);
  const rare = Math.max(4, lines.length * 0.04);
  return said.some((s) => {
    const mine = [...terms(s)].filter((w) => seen.has(w));
    return lines.some((l) => {
      if (!l.figure) return false;
      const shared = mine.filter((w) => l.words.has(w));
      return shared.length >= 2 || (shared.length === 1 && seen.get(shared[0]) <= rare);
    });
  });
}

module.exports = { checkable, statesFigure, proposes };
