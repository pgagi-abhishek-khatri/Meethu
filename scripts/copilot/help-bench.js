// One labelled Help moment on the real service, for the price of that one press: the transcript up to the moment is
// fed at its own times, Help is pressed, and the card is kept. No decider, no summary, no recap, no ledger calls.
// Calls go through the record/replay cache (lib/modelCache.js), so a repeated run is free.
//
//   npx electron scripts/copilot/help-bench.js --moment m1:H1 [--agent] [--models offline|record] [--max-cost 0.02]
//       [--model anthropic/claude-haiku-5.5] [--project Kivara] [--no-web] [--out copilot-logs/help-bench/run.jsonl]
//
// Moments and what a good card says: copilot-logs/focus-eval/labels (not in git). Appends one JSON row per run.
// Each run leaves its throwaway profile (a copy of the project index, about 45 MB) in copilot-logs/help-bench/profiles.
const { app, BrowserWindow, screen, ipcMain, dialog, safeStorage } = require("electron");
const fs = require("fs");
const path = require("path");
const { startCopilot, root } = require("./lib/startCopilot");
const { snapshotProjects } = require("./lib/snapshotProjects");
const { installModelCache } = require("./lib/modelCache");
require("dotenv").config({ path: path.join(root, ".env"), quiet: true });

const argv = process.argv.slice(process.argv.findIndex((a) => a.endsWith("help-bench.js")) + 1);
const opt = (name, dflt) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : dflt);
const benchDir = path.join(root, "copilot-logs/help-bench");
// Which local project each private meeting belongs to: { "m1": "Project name" }. Never committed.
const projectsFile = path.join(benchDir, "projects.json");
const PROJECT = fs.existsSync(projectsFile) ? JSON.parse(fs.readFileSync(projectsFile, "utf8")) : {};
const profiles = path.join(benchDir, "profiles");
fs.mkdirSync(profiles, { recursive: true });
const profile = fs.mkdtempSync(path.join(profiles, "run-"));

async function main() {
  const [meeting, id] = String(opt("--moment", "")).split(":");
  const base = path.join(root, "copilot-logs/focus-eval");
  const label = JSON.parse(
    fs.readFileSync(path.join(base, "labels", `${meeting}.labels.json`), "utf8")
  ).help.find((h) => h.id === id);
  if (!label) throw new Error("no such moment");
  const segments = fs
    .readFileSync(path.join(base, "meetings", `${meeting}.jsonl`), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((r) => r.type === "segment")
    .slice(0, label.at_seg);
  const agent = argv.includes("--agent");
  const model = opt("--model", "anthropic/claude-haiku-5.5");
  const cache = installModelCache({
    dir: path.join(root, "copilot-logs/model-cache"),
    mode: opt("--models", "offline"),
    maxCost: Number(opt("--max-cost", 0.02)),
    log: console.log,
  });

  // The meeting's clock while lines are fed, then real time from the press on.
  let fixed = Date.parse(segments[0].at);
  let offset = null;
  const now = () => (offset == null ? fixed : Date.now() + offset);

  const project = opt("--project", PROJECT[meeting]);
  if (project) await snapshotProjects(profile);
  const env = { ...process.env, COPILOT_LOG: "1", COPILOT_SCREEN: "0" };
  env.COPILOT_HELP_MODEL = model;
  env.COPILOT_AI_MODEL = model; // the old path's planner runs on the main model
  env.COPILOT_AGENT = agent ? "1" : "0";
  delete env.ANTHROPIC_API_KEY;
  env.OPENROUTER_API_KEY ||= "sk-or-offline";
  const { copilot, invoke } = startCopilot({
    electron: { app, BrowserWindow, screen, ipcMain, dialog, safeStorage },
    dir: profile,
    logDir: profile,
    ui: false,
    env,
    engineOptions: {
      now,
      client: { systemOne: async () => ({ answers: {}, inputTokens: 0 }) }, // never decides anything
      llm: async () => ({ text: "" }),
    },
    settings: {
      screenWatch: false,
      endRecap: false,
      web: !argv.includes("--no-web"),
      userNames: "Abhishek, Abhi, Avishak",
    },
  });
  if (project) {
    const list = await invoke("projects-list");
    await invoke("project-active", list.find((p) => p.name.toLowerCase() === project.toLowerCase()).id, true);
  }

  let done;
  let helpId = null;
  const card = new Promise((r) => (done = r));
  const send = copilot.window.send.bind(copilot.window);
  copilot.window.send = (ch, e) => {
    // Only the pressed card: a closing line or another automatic card may finish first.
    if (e?.type === "card_start" && e.deliverable === "help") helpId = e.id;
    if (e?.id === helpId && ["card_done", "card_error", "card_skip"].includes(e?.type)) done(e);
    return send(ch, e);
  };
  copilot.begin();
  for (const s of segments) {
    fixed = Date.parse(s.at);
    copilot.onFinal({ text: s.text, source: s.source, speaker: s.speaker, timestamp: fixed });
  }
  await new Promise((r) => setTimeout(r, 1500)); // indexes warm, as they are mid-meeting
  offset = fixed + 2000 - Date.now();
  await invoke("help", {});
  const e = await Promise.race([
    card,
    new Promise((r) => setTimeout(r, 60000, { type: "timeout" })),
  ]);
  await new Promise((r) => setTimeout(r, 200));

  const dir = path.join(profile, "sessions");
  const rows = fs
    .readdirSync(dir)
    .flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").split("\n"))
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const answer = rows.find((r) => r.type === "answer_call" && r.tier === "help");
  const kept = ["gather", "plan", "plan_error", "answer_error", "code_error"];
  const row = {
    moment: `${meeting}:${id}`,
    agent,
    model,
    ideal: label.ideal,
    must_not: label.must_not,
    focus: rows.find((r) => r.type === "help_start")?.focus,
    title: e.title,
    body: e.body,
    raw: answer?.text,
    error: e.type === "card_done" ? undefined : `${e.type} ${e.message ?? ""}`,
    firstWordsMs: e.timing?.firstVisibleMs,
    totalMs: e.timing?.sinceTriggerMs,
    spent: cache.stats.spent,
    cached: cache.stats.hits,
    promptChars: answer ? JSON.stringify(answer.messages).length : 0,
    web: answer?.web,
    searched: e.sources?.length ?? 0,
    lookup: rows.filter((r) => kept.includes(r.type)),
    prompt: answer?.messages?.[1]?.content,
  };
  const out = path.resolve(opt("--out", path.join(benchDir, "run.jsonl")));
  fs.appendFileSync(out, JSON.stringify(row) + "\n");
  const g = row.lookup.find((r) => r.type === "gather");
  const calls = (g?.rounds ?? []).flatMap((r) =>
    r.calls.map(
      (c) => `${c.tool}(${JSON.stringify(c.args)})=${c.chars}${c.error ? ` ${c.error}` : ""}`
    )
  );
  console.log(
    `${row.moment} ${agent ? "AGENT" : "today"} first ${row.firstWordsMs} ms, total ${row.totalMs} ms, $${row.spent.toFixed(4)}, web ${row.web}` +
      (g ? `, ${g.why} after ${g.rounds.length} round(s) ${g.ms} ms: ${calls.join(", ")}` : "")
  );
  console.log(`  ${row.error ?? `${row.title}\n  ${String(row.body).replace(/\n+/g, "\n  ")}`}`);
}

app.disableHardwareAcceleration();
app.setPath("userData", profile);
app.on("window-all-closed", () => {});
app.whenReady().then(() =>
  main().then(
    () => app.exit(0),
    (error) => {
      console.error(error);
      app.exit(1);
    }
  )
);
