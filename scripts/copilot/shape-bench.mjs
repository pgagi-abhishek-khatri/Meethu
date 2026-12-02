// Card-shape bench: runs the real main model on scripted moments (each with the shape it should take) and on real
// question moments from copilot-logs/sessions, and reports the shape every card came back in.
// node scripts/copilot/shape-bench.mjs [out.json]
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, "../..");
require(path.join(root, "node_modules/dotenv")).config({ path: path.join(root, ".env"), quiet: true });
const { getCopilotAiConfig } = require(path.join(root, "src/copilot/config/aiDefaults"));
const { createMainModel } = require(path.join(root, "src/copilot/main/mainCall"));
const { createAnswerRunner } = require(path.join(root, "src/copilot/main/answerRunner"));
const { speakerLabel } = require(path.join(root, "src/copilot/core/decision/buildState"));

const ai = getCopilotAiConfig();
const base = createMainModel({ apiKey: ai.apiKey, model: ai.model });
const noTitle = []; // raw replies without a TITLE line, to see what the model did instead
const runner = createAnswerRunner({
  model: (o) =>
    base(o).then((r) => {
      if (!/^\s*\**TITLE/im.test(r.text ?? "") && !/^\s*SKIP/i.test(r.text ?? "")) noTitle.push(r.text);
      return r;
    }),
});

// The shape a body is in, from its lines.
export function shapeOf(body = "") {
  const ls = body.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!ls.length) return "empty";
  if (ls.some((l) => l.startsWith("|"))) return "compare";
  const q = ls.filter((l) => l.startsWith(">"));
  if (q.length && q.length >= ls.length - 1) return q.every((l) => /\?\s*$/.test(l)) ? "ask" : "say";
  if (ls.some((l) => /^\d+[.)]\s/.test(l))) return "steps";
  if (/,? not /i.test(ls[0]) && /^\*\*/.test(ls[0]) && ls.length <= 2) return "correct";
  if (/^\*\*[^*]{1,40}\*\*/.test(ls[0]) && !ls[0].startsWith("- ")) return "answer";
  if (!ls[0].startsWith("- ") && ls.slice(1).some((l) => l.startsWith("- "))) return "explain";
  if (ls.every((l) => l.startsWith("- "))) return "bullets";
  return "prose";
}

const seg = (label, text, i) => ({
  id: i + 1,
  source: label === "USER" ? "mic" : "system",
  speaker: label === "USER" ? "mic:1" : `system:${label.split("-")[1] ?? 1}`,
  text,
  final: true,
  at: 1,
});
const S = (deliverable, expect, lines, extra = {}) => ({ deliverable, expect, lines, ...extra });
const SCRIPTED = {
  "client asks USER directly about timeline": S("talking_points", ["say"], [
    ["OTHER-1", "We liked the demo. We have a board meeting on the twentieth."],
    ["OTHER-1", "So honestly, can you get the reporting module live for us before then?"],
  ]),
  "client objection on price, asked to USER": S("talking_points", ["say"], [
    ["OTHER-1", "Your quote came in about thirty percent above the other vendor."],
    ["OTHER-1", "Why should we pay that much more for you? What would you say to my CFO?"],
  ]),
  "vague client need (discovery)": S("explanation", ["ask", "explain"], [
    ["USER", "So tell me a bit about how reporting works today."],
    ["OTHER-1", "It is kind of painful, a lot of manual stuff, and leadership is not happy with it."],
    ["OTHER-1", "We just need it to be better, faster I guess."],
  ]),
  "plain factual question": S("quick_answer", ["answer"], [
    ["OTHER-1", "Quick one, does Slack support threads inside a direct message?"],
  ]),
  "term explanation": S("explanation", ["explain"], [
    ["OTHER-2", "Our security team will ask whether you do SOC 2 Type 2 or just Type 1."],
    ["USER", "Right, the SOC 2 thing."],
  ]),
  "weighing two options": S("explanation", ["compare"], [
    ["OTHER-1", "We are torn between hosting on AWS or on Google Cloud for this project."],
    ["OTHER-2", "Cost and how well it plays with BigQuery matter most to us. Which one makes more sense?"],
  ]),
  "wrong fact just said": S("verify", ["correct"], [
    ["USER", "And as you know, the GDPR fine can go up to two percent of global turnover at most."],
  ]),
  "how-to plan": S("plan", ["steps"], [
    ["OTHER-1", "How would we actually roll out single sign on with Okta for our three hundred staff?"],
  ]),
  "client asks if it works with their tool": S("quick_answer", ["answer", "say"], [
    ["OTHER-1", "Does Google Sheets have a built in way to pull data from a web page?"],
  ]),
  "meeting ending": S("closing", ["say"], [
    ["USER", "Okay so we agreed I send the proposal by Friday and you loop in IT."],
    ["OTHER-1", "Yes, sounds good. I think that is all from our side, thanks."],
  ]),
};

const jobs = Object.entries(SCRIPTED).map(([name, s]) => ({
  name,
  deliverable: s.deliverable,
  expect: s.expect,
  proactive: true,
  transcript: s.lines.map(([l, t], i) => seg(l, t, i)),
  focus: s.lines.slice(-2).map(([l, t]) => `${l}: ${t}`).join(" "),
}));

// Real moments: a question from another speaker in the logged meetings (a few per meeting).
const dir = path.join(root, "copilot-logs/sessions");
for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
  const segs = fs
    .readFileSync(path.join(dir, f), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((e) => e?.type === "segment" && e.text)
    .map((s, k) => ({ ...s, id: k + 1, final: true, at: 1 }));
  const qs = segs.filter((s) => speakerLabel(s) !== "USER" && /\?\s*$/.test(s.text) && s.text.split(" ").length >= 8);
  for (const q of qs.filter((_, i) => i % Math.max(1, Math.floor(qs.length / 2)) === 0).slice(0, 2)) {
    const upto = segs.filter((s) => s.id <= q.id).slice(-20);
    jobs.push({
      name: `${f.slice(8, 24)} #${q.id}`,
      deliverable: /\byou\b|\byour\b/i.test(q.text) ? "talking_points" : "quick_answer",
      expect: null,
      proactive: true,
      transcript: upto,
      focus: upto.slice(-2).map((s) => `${speakerLabel(s)}: ${s.text}`).join(" "),
    });
  }
}

const out = [];
let k = 0;
await Promise.all(
  Array.from({ length: 4 }, async () => {
    while (k < jobs.length) {
      const j = jobs[k++];
      const card = await runner.run({
        id: `c${k}`,
        deliverable: j.deliverable,
        tier: "fast",
        web: false,
        proactive: j.proactive,
        focus: j.focus,
        context: { meeting: { title: "Live meeting" }, summary: "", transcript: j.transcript, contextSeconds: 0, thread: [] },
      }).done;
      const shape = card?.skipped ? "SKIP" : shapeOf(card?.body);
      out.push({ ...j, transcript: undefined, shape, card: { title: card?.title, body: card?.body, skip: card?.reason } });
    }
  })
);
let ok = 0;
let scored = 0;
for (const o of out.sort((a, b) => (a.expect ? 0 : 1) - (b.expect ? 0 : 1))) {
  const good = o.expect ? o.expect.includes(o.shape) : null;
  if (o.expect) {
    scored++;
    ok += good;
  }
  console.log(`\n${good === null ? "--" : good ? "OK" : "XX"} [${o.deliverable} -> ${o.shape}${o.expect ? ` want ${o.expect.join("|")}` : ""}] ${o.name}\n   ${o.focus.slice(0, 160)}\n   TITLE: ${o.card.title ?? ""}\n   ${(o.card.body ?? o.card.skip ?? "").split("\n").join("\n   ")}`);
}
console.log(`\nscripted shape agreement ${ok}/${scored}; real shapes: ${JSON.stringify(out.filter((o) => !o.expect).reduce((m, o) => ((m[o.shape] = (m[o.shape] ?? 0) + 1), m), {}))}`);
if (noTitle.length) console.log(`\nreplies without TITLE: ${noTitle.length}\n${noTitle.map((t) => `>>> ${t.slice(0, 200)}`).join("\n")}`);
if (process.argv[2]) fs.writeFileSync(process.argv[2], JSON.stringify(out, null, 1));
