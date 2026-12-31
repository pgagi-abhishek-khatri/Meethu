// Which figures in the words to say are nowhere in what the model was given? A wrong price or date said aloud costs the
// USER more than a missing one. Free and local. A sum the model worked out from figures it had is fine, and so is a
// rounded one; small counts ("2 steps") are not looked at.
// ponytail: figures only. A name the sources do not hold is usually general knowledge ("PostgreSQL"), so flagging
// names would mostly be wrong.
const { isPoint } = require("./parseAnswer");

const SCALE = {
  k: 1e3,
  thousand: 1e3,
  lakh: 1e5,
  lakhs: 1e5,
  m: 1e6,
  mn: 1e6,
  million: 1e6,
  crore: 1e7,
  crores: 1e7,
  bn: 1e9,
  b: 1e9,
  billion: 1e9,
};
const WORDS = Object.fromEntries(
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty"
    .split(" ")
    .map((w, i) => [w, i])
    .concat(
      "thirty forty fifty sixty seventy eighty ninety hundred"
        .split(" ")
        .map((w, i) => [w, 30 + i * 10])
    )
    .concat([
      ["half", 50],
      ["third", 33],
      ["quarter", 25],
      ["double", 100],
      ["dozen", 12],
    ])
);
const FIGURE =
  /(?<![\p{L}\d.])([$€£₹]\s?)?(\d[\d,]*(?:\.\d+)?)(?:\s?(%|percent\b|k\b|mn?\b|bn?\b|thousand\b|lakhs?\b|million\b|crores?\b|billion\b))?/giu;

function figures(text) {
  return [...String(text ?? "").matchAll(FIGURE)].map(([shown, money, digits, unit]) => {
    const raw = Number(digits.replace(/,/g, ""));
    return {
      shown: shown.trim().replace(/,$/, ""),
      raw,
      value: raw * (SCALE[unit?.toLowerCase()] ?? 1),
      exact: !!(money || unit),
    };
  });
}

const wordNumbers = (text) =>
  [
    ...String(text ?? "")
      .toLowerCase()
      .matchAll(/[a-z]+/g),
  ].flatMap(([w]) => (Object.hasOwn(WORDS, w) ? [WORDS[w]] : []));
const near = (a, b) => a === b || (a >= 20 && Math.abs(a - b) <= Math.abs(a) * 0.02);

// body: the finished card; given: everything the model was sent; worked: its whole reply (its private FACTS line holds
// the parts of a sum). Returns the figures as they were written, at most two.
function unsupportedFigures(body, given, worked = "") {
  const said = String(body ?? "")
    .split("\n")
    .filter((l) => isPoint(l) && !/only for you|not confirmed/i.test(l) && !/\?\W*$/.test(l))
    .flatMap(figures)
    .filter((f) => f.value >= 10 || f.exact);
  if (!said.length) return [];
  // "B2B", "v2.1" and "Q3" are read loosely here: more given figures only means fewer warnings.
  const known = new Set(
    [...String(given).matchAll(/\d[\d,]*(?:\.\d+)?/g)].map(([d]) => Number(d.replace(/,/g, "")))
  );
  for (const f of figures(given)) known.add(f.value);
  for (const n of wordNumbers(given)) known.add(n);
  const all = [...known];
  const has = (f) => all.some((k) => near(k, f.value) || k === f.raw);
  // Sums: from the figures of the reply that were given, and the ones everybody knows (days, months, a hundred).
  const parts = [
    ...new Set([
      ...figures(worked)
        .filter(has)
        .map((f) => f.value),
      ...wordNumbers(worked),
      7,
      12,
      60,
      100,
      365,
    ]),
  ].slice(0, 40);
  const sums = parts.flatMap((a) =>
    parts.flatMap((b) => [
      a + b,
      a - b,
      a * b,
      a / b,
      (a * b) / 100,
      (a / b) * 100,
      a * (1 - b / 100),
      a * (1 + b / 100),
    ])
  );
  const open = said.filter((f) => !has(f) && !sums.some((k) => near(k, f.value)));
  return [...new Set(open.map((f) => f.shown))].slice(0, 2);
}

module.exports = { unsupportedFigures };
