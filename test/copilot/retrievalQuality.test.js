const test = require("node:test");
const assert = require("node:assert/strict");
const { extractSections } = require("../../src/copilot/rag/deltaIngest");
const { rerankAndDedupe } = require("../../src/copilot/rag/rerank");

const para = (n) =>
  `Paragraph ${n} explains how the refund policy applies when a customer cancels within the first billing cycle and what happens to the invoice. `
    .repeat(2)
    .trim();
const BIG = `# Refund Policy\n\n${Array.from({ length: 14 }, (_, i) => para(i)).join("\n\n")}`;

test("oversized sections are split into sub-sections when a limit is given, each keeping its heading and metadata", () => {
  const whole = extractSections(BIG, { sourceFilename: "plans.md" });
  assert.equal(whole.length, 1, "no limit, no change");
  const parts = extractSections(BIG, { sourceFilename: "plans.md", maxSectionChars: 1350 });
  assert.ok(parts.length > 3);
  for (const p of parts) {
    assert.ok(p.original_text.length <= 1500, `${p.original_text.length} chars`);
    assert.equal(p.section_title, "Refund Policy");
    assert.match(p.original_text, /^# Refund Policy/);
  }
  assert.equal(new Set(parts.map((p) => p.section_id)).size, parts.length, "unique ids");
  assert.equal(new Set(parts.map((p) => p.content_hash)).size, parts.length, "distinct hashes");
  assert.deepEqual(
    parts.map((p) => p.extraction_order),
    parts.map((_, i) => i)
  );
  const joined = parts.map((p) => p.body_text).join(" ");
  assert.match(joined, /Paragraph 0 /);
  assert.match(joined, /Paragraph 13 /);
});

test("a section within the limit is not touched", () => {
  const small = extractSections("# Short\n\nOne small body that is well within any limit at all.", {
    maxSectionChars: 1350,
  });
  assert.equal(small.length, 1);
});

const cand = (id, file, where, text, extra = {}) => ({
  id,
  file,
  where,
  text,
  rank: 0,
  cos: 0.7,
  ...extra,
});

test("near-identical chunks collapse to the best-ranked one", () => {
  const a = cand(
    1,
    "plans.md",
    "Configuration Checklist",
    "Configuration Checklist\n\nSet the API key and region before the first run."
  );
  const b = cand(
    2,
    "plans.md",
    "Configuration Checklist",
    "configuration  checklist\n\nSet the API key, and region before the first run!"
  );
  const c = cand(3, "plans.md", "Pricing", "Gold costs 99 dollars per month.");
  const out = rerankAndDedupe([a, b, c], { query: "api key region configuration" });
  assert.deepEqual(out.map((x) => x.id).sort(), [1, 3]);
});

test("source diversity: no more than two chunks from one section while other matches wait", () => {
  const same = [1, 2, 3, 4].map((i) =>
    cand(
      i,
      "a.md",
      "Billing",
      `Billing detail number ${i} about invoices and refunds for tier ${i}.`,
      { cos: 0.9 - i * 0.01 }
    )
  );
  const other = cand(
    9,
    "b.md",
    "Refunds",
    "Refunds go back to the original payment method within five days.",
    { cos: 0.6 }
  );
  const out = rerankAndDedupe([...same, other], { query: "refunds invoices" });
  const firstThree = out.slice(0, 3);
  assert.equal(firstThree.filter((x) => x.file === "a.md").length, 2);
  assert.ok(firstThree.some((x) => x.id === 9));
  assert.equal(out.length, 5, "the held-back chunks still follow, so a roomy budget is not wasted");
});

test("a chunk that holds the exact words asked outranks a closer-sounding one that does not", () => {
  const vague = cand(
    1,
    "a.md",
    "Overview",
    "Our product helps teams work together in many ways every day.",
    { cos: 0.8, rank: 0 }
  );
  const exact = cand(
    2,
    "a.md",
    "Limits",
    "The upload limit is 25 MB per file and the project limit is 1 GB.",
    { cos: 0.72, rank: 1 }
  );
  const out = rerankAndDedupe([vague, exact], { query: "what is the upload limit per file" });
  assert.equal(out[0].id, 2);
});

test("the order is stable for equal scores and an empty list is fine", () => {
  assert.deepEqual(rerankAndDedupe([], { query: "x" }), []);
  const x = cand(1, "a.md", "A", "alpha beta gamma delta epsilon one");
  const y = cand(2, "b.md", "B", "zeta eta theta iota kappa two");
  assert.deepEqual(
    rerankAndDedupe([x, y], { query: "" }).map((c) => c.id),
    [1, 2]
  );
});

test("an out-of-range cosine cannot swamp the other signals", () => {
  const exact = cand(
    1,
    "a.md",
    "Orders",
    "Purchase orders above 5000 dollars must be signed off by the finance director.",
    { cos: 0.5, rank: 0 }
  );
  const noisy = cand(
    2,
    "b.md",
    "Vacation",
    "Unused vacation days are carried over up to five days into the next year.",
    { cos: 14, rank: 3 }
  );
  const out = rerankAndDedupe([exact, noisy], {
    query: "who signs off purchase orders above 5000",
  });
  assert.equal(out[0].id, 1);
});
