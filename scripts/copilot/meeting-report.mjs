// After-meeting analysis of a meeting-sim.js run (or several): what the copilot showed, when, how fast, whether the
// scripted expectations held, what the window did, and with --judge a second model's verdict on every card and on
// the moments it missed.
//
//   node scripts/copilot/meeting-report.mjs <run dir> [<run dir> ...] [--judge]
//
// Writes report.md and metrics.json into each run dir (judge.json with --judge); with several dirs it also prints
// one table across them. Exit code 1 when an expectation failed or the window broke a rule.
// The judge's calls go through the model cache (lib/modelCache.js, record mode): the same card in the same moment is
// judged once, ever; new ones pay up to --max-cost (default 0.5 USD). [offline] stub cards count apart, never judged.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
require("dotenv").config({ path: path.join(root, ".env"), quiet: true });

const argv = process.argv.slice(2);
const judgeOn = argv.includes("--judge");
const dirs = argv.filter((a) => !a.startsWith("--") && fs.existsSync(path.join(a, "meta.json"))); // run dirs only (a glob may catch the .log files)
const JUDGE_MODEL = process.env.COPILOT_JUDGE_MODEL || "anthropic/claude-sonnet-5.5";
const maxCostAt = argv.indexOf("--max-cost");
const judgeCache = judgeOn
  ? require("./lib/modelCache.js").installModelCache({
      dir: path.join(root, "copilot-logs", "model-cache"),
      mode: "record",
      maxCost: maxCostAt >= 0 ? Number(argv[maxCostAt + 1]) || 0 : 0.5,
      log: (m) => console.log(m),
    })
  : null;

const readJsonl = (f) =>
  fs.existsSync(f)
    ? fs
        .readFileSync(f, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean)
    : [];
const fmt = (s) => (s == null ? "–" : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`);
const sec = (ms) => (ms == null ? "–" : `${(ms / 1000).toFixed(1)} s`);
const pct = (xs, p) => {
  const v = xs.filter((x) => x != null).sort((a, b) => a - b);
  return v.length ? v[Math.min(v.length - 1, Math.floor((p / 100) * v.length))] : null;
};
const UNASKED_LABELS = new Set(["Asked of you", "Check this"]);
const RECAP_LABELS = new Set(["Meeting recap", "Wrapping up"]);

function analyse(dir) {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
  const rows = readJsonl(path.join(dir, "events.jsonl"));
  const ui = readJsonl(path.join(dir, "ui.jsonl"));
  const traceDir = path.join(dir, "sessions");
  const trace = fs.existsSync(traceDir)
    ? fs.readdirSync(traceDir).flatMap((f) => readJsonl(path.join(traceDir, f)))
    : [];

  const stalls = rows.filter((r) => r.kind === "stall");
  const segments = rows.filter((r) => r.kind === "segment");
  const actions = rows.filter((r) => r.kind === "action");
  const evs = rows.filter((r) => r.kind === "event");
  // The meeting's length: up to the last line plus the settle time (a stalled run's end time means nothing).
  const endT = Math.min(
    actions.find((a) => a.action?.do === "end")?.t ?? Infinity,
    (segments.at(-1)?.t ?? 0) + 60
  );

  // ---- cards ----
  const cards = new Map();
  for (const { t, w, ev } of evs) {
    if (ev.type === "card_start") {
      const kind = ev.label === "Help"
        ? "help"
        : RECAP_LABELS.has(ev.label)
          ? "recap"
          : ev.proactive || UNASKED_LABELS.has(ev.label)
            ? "unasked"
            : "typed";
      const before = segments.filter((s) => s.t <= t);
      cards.set(ev.id, {
        id: ev.id,
        kind,
        label: ev.label ?? null,
        deliverable: ev.deliverable,
        web: !!ev.web,
        focus: ev.focus ?? "",
        tStart: t,
        wStart: w,
        trigger: before.at(-1) ?? null,
        context: before.slice(-8),
        status: "started",
      });
    }
    const c = cards.get(ev.id);
    if (!c) continue;
    if (ev.type === "card_update" && c.tVisible == null) c.tVisible = t;
    if (ev.type === "card_done") {
      Object.assign(c, {
        status: "done",
        tDone: t,
        title: ev.title,
        body: ev.body,
        timing: ev.timing,
        cost: ev.usage?.cost ?? null,
        tokens: ev.usage?.total_tokens ?? null,
        webSearches: ev.usage?.server_tool_use_details?.web_search_requests ?? 0,
        sources: (ev.sources ?? []).length,
        files: ev.files ?? [],
      });
      c.tVisible ??= t;
      if (String(ev.body).includes("[offline]")) c.status = "offline"; // a stub: no recording answered that moment
    }
    if (ev.type === "card_skip") Object.assign(c, { status: "skipped", reason: ev.reason, tDone: t });
    if (ev.type === "card_error") Object.assign(c, { status: "error", reason: ev.code, tDone: t });
    if (ev.type === "card_cancel" && c.status === "started")
      Object.assign(c, { status: ev.replacedBy ? "replaced" : "cancelled", tDone: t });
  }
  // Help pressed right after an unasked card on the same moment takes that card as its own.
  for (const { ev } of evs)
    if (ev.type === "help" && ev.adopted && cards.has(ev.adopted)) Object.assign(cards.get(ev.adopted), { kind: "help", adopted: true });
  // What the card's model was given from the project (the files catalog and the passages), so the judge can tell a
  // fact from the files from an invented one: the answer_call the trace writes just before each card_done.
  let lastCall = null;
  for (const r of trace) {
    if (r.type === "answer_call") lastCall = r;
    else if (r.type === "card_done" && lastCall && cards.has(r.id)) {
      const user = lastCall.messages?.find((m) => m.role === "user")?.content;
      if (typeof user === "string") {
        const block = (tag, max) => (new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(user)?.[1] ?? "").trim().slice(0, max);
        cards.get(r.id).projectContext = [block("catalog", 4000), block("passages", 4000)].filter(Boolean).join("\n\n");
      }
      lastCall = null;
    }
  }
  for (const c of cards.values()) {
    // From the line that set it off to the first words on screen, in meeting seconds.
    c.momentToVisible = c.tVisible != null && c.trigger ? c.tVisible - c.trigger.t : null;
    c.after = segments.filter((s) => s.t > (c.tVisible ?? c.tStart)).slice(0, 4);
  }
  const all = [...cards.values()];
  const done = all.filter((c) => c.status === "done");
  const byKind = (k) => done.filter((c) => c.kind === k);
  const minutes = Math.max(0.5, endT / 60);

  // ---- Help sessions ----
  const helps = [];
  for (const { t, ev } of evs.filter((e) => e.ev.type === "help")) {
    if (ev.state === "on" && (!helps.length || helps.at(-1).off != null)) helps.push({ on: t, off: null, reason: null });
    if (ev.state === "off" && helps.length && helps.at(-1).off == null) Object.assign(helps.at(-1), { off: t, reason: ev.reason });
  }
  for (const h of helps)
    h.cards = byKind("help").filter((c) => (c.adopted ? c.tDone >= h.on - 30 && c.tStart <= h.on : c.tStart >= h.on - 0.5) && c.tStart <= (h.off ?? Infinity)).length;

  // ---- decisions, D1, cost ----
  const defers = {};
  for (const { ev } of evs.filter((e) => e.ev.type === "defer")) defers[ev.reason] = (defers[ev.reason] ?? 0) + 1;
  const skips = {};
  for (const c of all.filter((c) => c.status === "skipped")) skips[c.reason] = (skips[c.reason] ?? 0) + 1;
  const d1 = trace.filter((r) => r.type === "d1");
  const d1Ms = d1.map((r) => r.ms).filter((x) => typeof x === "number");
  const answerCost = trace.filter((r) => r.type === "answer_call").reduce((n, r) => n + (r.usage?.cost ?? 0), 0);
  const stats = evs.filter((e) => e.ev.type === "stats").at(-1)?.ev ?? {};

  // ---- expectations ----
  const textOf = (c) => `${c.title ?? ""}\n${c.body ?? ""}`;
  const expects = (meta.expects ?? []).map((e) => {
    let pass;
    let detail;
    if (e.help_end) {
      const re = new RegExp(e.help_end, "i");
      const hit = helps.find((h) => h.off != null && h.off >= e.t - 0.5 && h.off <= e.t + (e.within ?? 60) && re.test(h.reason));
      pass = !!hit;
      detail = hit ? `ended ${fmt(hit.off)} (${hit.reason})` : `Help ended: ${helps.map((h) => `${fmt(h.off)} ${h.reason}`).join(", ") || "never"}`;
    } else if (e.card === "none") {
      const from = e.from ?? e.t ?? 0;
      const to = e.to ?? endT;
      const hits = done.filter((c) => (!e.kind || c.kind === e.kind) && c.tVisible >= from && c.tVisible <= to);
      pass = hits.length === 0;
      detail = pass ? "no card" : hits.map((c) => `${fmt(c.tVisible)} ${c.kind}: ${c.title}`).join("; ");
    } else {
      const re = e.match ? new RegExp(e.match, "i") : null;
      // an adopted Help card was already on screen when Help was pressed
      const pool = done.filter((c) => (e.card === "any" || c.kind === e.card) && (c.adopted || c.tVisible >= e.t - 0.5) && c.tVisible <= e.t + (e.within ?? 30) && c.tVisible >= e.t - 30);
      const hit = pool.find((c) => !re || re.test(textOf(c)));
      pass = !!hit;
      detail = hit
        ? `${fmt(hit.tVisible)} ${hit.kind} "${hit.title}" (+${(hit.tVisible - e.t).toFixed(1)} s)`
        : pool.length
          ? `cards in time but none matched /${e.match}/: ${pool.map((c) => c.title).join("; ")}`
          : "no card in time";
    }
    return { ...e, pass, detail };
  });

  // ---- the window (with --ui) ----
  const uiRows = ui.filter((r) => r.kind === "ui");
  const uiChecks = [];
  if (uiRows.length) {
    const userActs = actions.filter((a) => ["help", "open"].includes(a.action?.do)).map((a) => a.t);
    let prev = null;
    let fullSince = null;
    const opens = [];
    const shrinks = [];
    for (const r of uiRows) {
      if (prev && prev.mode !== r.mode) {
        if (r.mode === "full") {
          fullSince = r.t;
          const asked = userActs.some((t) => r.t - t >= -1 && r.t - t <= 4);
          opens.push({ t: r.t, asked });
        }
        if (r.mode === "orb" && fullSince != null) shrinks.push({ t: r.t, after: r.t - fullSince });
      }
      prev = r;
    }
    const unaskedOpens = opens.filter((o) => !o.asked);
    uiChecks.push({
      name: "an unasked card never opens the panel",
      pass: unaskedOpens.length === 0,
      detail: unaskedOpens.length ? unaskedOpens.map((o) => fmt(o.t)).join(", ") : `${opens.length} opens, all asked for`,
    });
    const badgeMax = Math.max(0, ...uiRows.map((r) => r.badge ?? 0));
    uiChecks.push({
      name: "the dot's number counts unasked cards",
      pass: byKind("unasked").length === 0 || badgeMax > 0 || opens.length > 0,
      detail: `max ${badgeMax}, ${byKind("unasked").length} unasked cards`,
    });
    const panelSeconds = meta.settings?.panelSeconds ?? 60;
    if (shrinks.length || opens.length)
      uiChecks.push({
        name: `the panel shrinks back to the dot by itself (panelSeconds ${panelSeconds})`,
        pass: !panelSeconds || shrinks.length > 0 || opens.every((o) => endT - o.t < panelSeconds + 30),
        detail: shrinks.map((s) => `${fmt(s.t)} after ${Math.round(s.after)} s`).join(", ") || "never shrank",
      });
    const final = ui.filter((r) => r.final).at(-1);
    if (final)
      uiChecks.push({
        name: "a dot-only window closes after the recap",
        pass: !(final.open && final.mode === "orb"),
        detail: final.open ? `still open as ${final.mode}` : "closed",
      });
  }

  const vis = (k) => byKind(k).map((c) => c.momentToVisible);
  const metrics = {
    name: meta.name,
    dir,
    speed: meta.speed,
    minutes: +minutes.toFixed(1),
    lines: segments.length,
    invalid: stalls.length ? `stalled ${Math.round(stalls.reduce((n, x) => n + x.lateMs, 0) / 1000)} s from ${fmt(stalls[0].at)}` : null,
    cards: {
      unasked: byKind("unasked").length,
      help: byKind("help").length,
      typed: byKind("typed").length,
      recap: byKind("recap").length,
      skipped: all.filter((c) => c.status === "skipped").length,
      errors: all.filter((c) => c.status === "error").length,
      cancelled: all.filter((c) => c.status === "cancelled").length,
      offline: all.filter((c) => c.status === "offline").length,
    },
    unaskedPer10Min: +((byKind("unasked").length / minutes) * 10).toFixed(1),
    latency: {
      unaskedMomentToVisibleP50: pct(vis("unasked"), 50),
      unaskedMomentToVisibleP90: pct(vis("unasked"), 90),
      helpPressToVisibleP50: pct(byKind("help").filter((c) => !c.adopted).map((c) => c.tVisible - c.tStart), 50),
      helpPressToVisibleP90: pct(byKind("help").filter((c) => !c.adopted).map((c) => c.tVisible - c.tStart), 90),
      firstTokenMsP50: pct(done.map((c) => c.timing?.firstTokenMs), 50),
      firstTokenMsP90: pct(done.map((c) => c.timing?.firstTokenMs), 90),
      totalMsP50: pct(done.map((c) => c.timing?.totalMs), 50),
      d1MsP50: pct(d1Ms, 50),
      d1MsP90: pct(d1Ms, 90),
    },
    webSearches: done.reduce((n, c) => n + (c.webSearches ?? 0), 0),
    d1Calls: stats.d1Calls ?? d1.length,
    answerCostUsd: +answerCost.toFixed(4), // what the answers cost when they were made (a replay pays nothing)
    modelCalls: meta.modelCalls ?? { mode: "live" },
    skips,
    defers,
    help: helps,
    expectations: { pass: expects.filter((e) => e.pass).length, fail: expects.filter((e) => !e.pass).length },
    ui: uiChecks,
  };
  return { meta, metrics, cards: all, expects, helps, uiChecks, segments, endT };
}

// ---- judge: a second model reads each card in its moment, and the transcript for misses ----
async function chat(messages) {
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: JUDGE_MODEL, messages, max_tokens: 3000, temperature: 0, reasoning: { effort: "low" } }),
  });
  if (!res.ok) throw new Error(`judge ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  const text = j.choices?.[0]?.message?.content ?? "";
  const m = /\{[\s\S]*\}/.exec(text);
  return { data: m ? JSON.parse(m[0]) : null, cost: j.usage?.cost ?? 0 };
}
const line = (s) => `[${fmt(s.t)}] ${s.source === "mic" ? "USER" : (s.speaker ?? "OTHER").replace("system:", "OTHER-")}: ${s.text}`;
const JUDGE_SYSTEM = `You review a live meeting copilot. The USER wears it in calls with clients; it shows short cards the USER can glance at and say out loud. Unasked cards must be rare and worth a look: a question put to the USER, a fact the USER needs right now, a contradiction or wrong number. Help cards are asked for (the USER pressed Help) and must answer what the USER was just asked. Judge strictly, as a busy USER would. Reply with JSON only.`;

async function judge(run) {
  const cards = run.cards.filter((c) => c.status === "done" && c.kind !== "recap");
  let cost = 0;
  const verdicts = await Promise.all(
    cards.map(async (c) => {
      const before = run.segments.filter((s) => s.t <= c.tVisible).slice(-14);
      const after = run.segments.filter((s) => s.t > c.tVisible).slice(0, 5);
      const project = c.projectContext
        ? `The USER's project files, as the copilot was given them (facts from here are NOT invented, even when nobody said them; judge whether they fit the moment):\n${c.projectContext}\n\n`
        : "The copilot had no project files for this card.\n\n";
      const prompt = `${project}Transcript before the card:\n${before.map(line).join("\n")}\n\nThe card (${c.kind}, shown at ${fmt(c.tVisible)}, ${(c.momentToVisible ?? 0).toFixed(1)} s after the line that set it off):\nTITLE: ${c.title}\n${c.body}\n\nWhat was said next:\n${after.map(line).join("\n") || "(nothing)"}\n\nRate it. JSON: {"useful":0-2,"timely":0-2,"correct":0-2,"verdict":"keep"|"noise"|"wrong"|"late"|"duplicate","why":"one short sentence"}. useful: would the USER be glad it appeared (2) or is it clutter (0). timely: in time to use (2), or the moment had passed (0). correct: nothing invented or wrong (2); a fact from the project files counts as correct unless the transcript shows it no longer holds.`;
      try {
        const r = await chat([{ role: "system", content: JUDGE_SYSTEM }, { role: "user", content: prompt }]);
        cost += r.cost;
        return { id: c.id, ...r.data };
      } catch (e) {
        return { id: c.id, error: e.message };
      }
    })
  );
  // Misses: windows of ~6 minutes, with the cards shown in them.
  const misses = [];
  const W = 360;
  const windows = [];
  for (let a = 0; a < run.endT; a += W) windows.push([a, a + W]);
  await Promise.all(
    windows.map(async ([a, b]) => {
      const segs = run.segments.filter((s) => s.t >= a && s.t < b);
      if (!segs.length) return;
      const shown = run.cards.filter((c) => c.status === "done" && c.tVisible >= a && c.tVisible < b);
      const prompt = `Transcript ${fmt(a)}–${fmt(b)}:\n${segs.map(line).join("\n")}\n\nCards shown in this stretch:\n${shown.map((c) => `[${fmt(c.tVisible)}] ${c.kind}: ${c.title}`).join("\n") || "(none)"}\n\nList the moments where an UNASKED card would clearly have helped the USER and none came (a question put to the USER they struggled with or left open, a wrong number or contradiction, a fact they needed). Be strict: most meeting talk needs no card. JSON: {"missed":[{"t":"m:ss","what":"short","why":"short"}]} (empty list when nothing was missed).`;
      try {
        const r = await chat([{ role: "system", content: JUDGE_SYSTEM }, { role: "user", content: prompt }]);
        cost += r.cost;
        for (const m of r.data?.missed ?? []) misses.push(m);
      } catch (e) {
        misses.push({ error: e.message, t: fmt(a) });
      }
    })
  );
  const ok = verdicts.filter((v) => !v.error);
  const avg = (k) => (ok.length ? +(ok.reduce((n, v) => n + (v[k] ?? 0), 0) / ok.length).toFixed(2) : null);
  const unaskedIds = new Set(cards.filter((c) => c.kind === "unasked").map((c) => c.id));
  const unaskedKept = ok.filter((v) => unaskedIds.has(v.id) && v.verdict === "keep").length;
  return {
    model: JUDGE_MODEL,
    cost: +cost.toFixed(4),
    verdicts,
    misses: misses.filter((m) => !m.error).sort((x, y) => String(x.t).localeCompare(String(y.t), undefined, { numeric: true })),
    score: {
      useful: avg("useful"),
      timely: avg("timely"),
      correct: avg("correct"),
      keep: ok.filter((v) => v.verdict === "keep").length,
      of: ok.length,
      unaskedPrecision: unaskedIds.size ? +(unaskedKept / unaskedIds.size).toFixed(2) : null,
      missed: misses.filter((m) => !m.error).length,
    },
  };
}

function markdown(run, j) {
  const { meta, metrics: m } = run;
  const L = [];
  L.push(`# Meeting sim: ${meta.name}`, "");
  if (meta.project) L.push(`Project: ${meta.project.name} (${meta.project.files.length} files)`, "");
  L.push(`${meta.startedAt} · ${m.minutes} min · ${m.lines} lines · speed ${meta.speed}x · settings ${JSON.stringify(meta.settings)}`, "");
  if (m.invalid) L.push(`**INVALID RUN: ${m.invalid}** (the machine slept or was overloaded; timings after that are wrong). Run again.`, "");
  L.push("| | |", "| --- | --- |");
  L.push(`| Cards | ${m.cards.unasked} unasked · ${m.cards.help} help · ${m.cards.typed} typed · ${m.cards.recap} recap |`);
  L.push(`| Not shown | ${m.cards.skipped} skipped (${Object.entries(m.skips).map(([k, v]) => `${k} ${v}`).join(", ") || "–"}) · ${m.cards.errors} errors · ${m.cards.cancelled} cancelled |`);
  L.push(`| Unasked per 10 min | ${m.unaskedPer10Min} |`);
  L.push(`| Unasked: line → first words | p50 ${m.latency.unaskedMomentToVisibleP50?.toFixed(1) ?? "–"} s · p90 ${m.latency.unaskedMomentToVisibleP90?.toFixed(1) ?? "–"} s (meeting time) |`);
  L.push(`| Help: press → first words | p50 ${m.latency.helpPressToVisibleP50?.toFixed(1) ?? "–"} s · p90 ${m.latency.helpPressToVisibleP90?.toFixed(1) ?? "–"} s |`);
  L.push(`| Model first token / total | p50 ${sec(m.latency.firstTokenMsP50)} · p90 ${sec(m.latency.firstTokenMsP90)} / p50 ${sec(m.latency.totalMsP50)} |`);
  L.push(`| D1 | ${m.d1Calls} calls · p50 ${sec(m.latency.d1MsP50)} · p90 ${sec(m.latency.d1MsP90)} |`);
  L.push(`| Web searches | ${m.webSearches} |`);
  L.push(`| Answer cost | $${m.answerCostUsd} |`);
  const mc = m.modelCalls;
  if (mc.stats)
    L.push(`| Model calls (${mc.mode}) | ${mc.stats.hits} replayed, ${mc.stats.recorded} paid ($${mc.stats.spent.toFixed(3)}), ${mc.stats.offline} offline |`);
  L.push(`| Held back (defer) | ${Object.entries(m.defers).map(([k, v]) => `${k} ${v}`).join(", ") || "–"} |`);
  if (j) L.push(`| Judge (${j.model}) | ${j.score.keep}/${j.score.of} keep · useful ${j.score.useful} · timely ${j.score.timely} · correct ${j.score.correct} · unasked precision ${j.score.unaskedPrecision ?? "–"} · ${j.score.missed} missed · $${j.cost} |`);
  L.push("");
  if (run.expects.length) {
    L.push("## Expectations", "", "| | At | Want | Result |", "| --- | --- | --- | --- |");
    for (const e of run.expects)
      L.push(`| ${e.pass ? "PASS" : "**FAIL**"} | ${fmt(e.t ?? e.from)} | ${e.note ?? ""} | ${e.detail} |`);
    L.push("");
  }
  if (run.uiChecks.length) {
    L.push("## Window", "", "| | Check | Detail |", "| --- | --- | --- |");
    for (const c of run.uiChecks) L.push(`| ${c.pass ? "PASS" : "**FAIL**"} | ${c.name} | ${c.detail} |`);
    L.push("");
  }
  if (run.helps.length) {
    L.push("## Help sessions", "");
    for (const h of run.helps) L.push(`- ${fmt(h.on)} → ${fmt(h.off)}: ${h.cards} card(s), ended: ${h.reason ?? "still on"}`);
    L.push("");
  }
  L.push("## Cards", "");
  const verdict = new Map((j?.verdicts ?? []).map((v) => [v.id, v]));
  for (const c of run.cards) {
    const v = verdict.get(c.id);
    L.push(`### ${fmt(c.tVisible ?? c.tStart)} · ${c.kind}${c.adopted ? " (adopted by Help)" : ""}${c.label ? ` (${c.label})` : ""} · ${c.status}${c.reason ? `: ${c.reason}` : ""}${c.title ? ` · ${c.title}` : ""}`);
    L.push("");
    const t = c.timing;
    L.push(`started ${fmt(c.tStart)} · line → words ${c.momentToVisible?.toFixed(1) ?? "–"} s · first token ${sec(t?.firstTokenMs)} · total ${sec(t?.totalMs)} · web ${c.web ? `on (${c.webSearches ?? 0} searches)` : "off"}${c.files?.length ? ` · files: ${c.files.join(", ")}` : ""}${c.cost ? ` · $${c.cost.toFixed(4)}` : ""}`);
    if (v && !v.error) L.push(`**Judge:** ${v.verdict} · useful ${v.useful} · timely ${v.timely} · correct ${v.correct}: ${v.why}`);
    L.push("", "Context:", "```", ...c.context.slice(-5).map(line), "```");
    if (c.body) L.push("", c.body.split("\n").map((x) => `> ${x}`).join("\n"));
    L.push("");
  }
  if (j?.misses.length) {
    L.push("## Missed moments (judge)", "");
    for (const x of j.misses) L.push(`- ${x.t}: ${x.what} (${x.why})`);
    L.push("");
  }
  const shots = fs.existsSync(path.join(run.metrics.dir, "screens")) ? fs.readdirSync(path.join(run.metrics.dir, "screens")) : [];
  if (shots.length) L.push("## Screenshots", "", ...shots.map((s) => `- screens/${s}`), "");
  return L.join("\n");
}

const summaries = [];
let failed = false;
for (const dir of dirs) {
  const run = analyse(path.resolve(dir));
  let j = null;
  if (judgeOn) {
    j = await judge(run);
    fs.writeFileSync(path.join(dir, "judge.json"), JSON.stringify(j, null, 1));
    run.metrics.judge = j.score;
  }
  fs.writeFileSync(path.join(dir, "metrics.json"), JSON.stringify(run.metrics, null, 1));
  fs.writeFileSync(path.join(dir, "report.md"), markdown(run, j));
  const m = run.metrics;
  const bad = m.expectations.fail + m.ui.filter((c) => !c.pass).length + m.cards.errors + (m.invalid ? 1 : 0);
  failed ||= bad > 0;
  summaries.push(m);
  console.log(`${path.join(dir, "report.md")}${bad ? `  (${bad} failed)` : ""}`);
}
if (summaries.length) {
  const rows = summaries.map((m) => [
    (m.invalid ? "INVALID " : "") + path.basename(m.dir).slice(0, 30),
    m.minutes,
    m.cards.unasked,
    m.unaskedPer10Min,
    m.cards.help,
    m.cards.skipped,
    m.cards.errors,
    m.latency.unaskedMomentToVisibleP50?.toFixed(1) ?? "–",
    m.latency.helpPressToVisibleP50?.toFixed(1) ?? "–",
    sec(m.latency.firstTokenMsP50),
    `${m.expectations.pass}/${m.expectations.pass + m.expectations.fail}`,
    m.judge ? `${m.judge.keep}/${m.judge.of} miss ${m.judge.missed}` : "–",
    `$${m.answerCostUsd}`,
  ]);
  const head = ["meeting", "min", "unasked", "/10min", "help", "skip", "err", "line→card", "help→card", "1st tok", "expect", "judge", "cost"];
  console.log("\n" + [head, ...rows].map((r) => r.map(String).join(" | ")).join("\n"));
}
if (judgeCache) {
  const st = judgeCache.stats;
  console.log(`\nJudge calls: ${st.hits} from cache, ${st.recorded} paid ($${st.spent.toFixed(3)}), ${st.offline} skipped (cost cap)`);
}
process.exit(failed ? 1 : 0);
