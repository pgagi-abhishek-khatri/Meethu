// Plays one labelled meeting into the real copilot service, quickly: the meeting clock runs at real speed only while a
// model call or a card is in progress and jumps over the rest, so latencies count as they would live. Writes every card
// and every decision with its meeting time; moment-score.mjs grades them (card needed? made? good?).
//
//   npx electron scripts/copilot/moment-run.js <name> --out <dir> [--models record] [--max-cost 0.3] [--help] [--agent]
//
// Meetings, labels and context files: copilot-logs/arena (not in git; SOURCES.md there says where they come from).
// --help presses Help 2 s after every labelled question instead of waiting for unasked cards. Runs are started by
// moment-score.mjs, several at a time.
const { app, BrowserWindow, screen, ipcMain, dialog, safeStorage } = require("electron");
const fs = require("fs");
const path = require("path");
const { startCopilot, root } = require("./lib/startCopilot");
const { snapshotProjects } = require("./lib/snapshotProjects");
const { installModelCache } = require("./lib/modelCache");
const { trackFetches, createMeetingClock } = require("./lib/meetingClock");
require("dotenv").config({ path: path.join(root, ".env"), quiet: true });

const argv = process.argv.slice(process.argv.findIndex((a) => a.endsWith("moment-run.js")) + 1);
const opt = (name, dflt) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : dflt);
const name = argv[0];
const arena = path.join(root, "copilot-logs/arena");
const out = path.resolve(opt("--out"));
const label = JSON.parse(fs.readFileSync(path.join(arena, "labels", `${name}.json`), "utf8"));
const profile = path.join(out, "profiles", name);
const indexed = path.join(arena, "indexed", name); // the meeting's own files, indexed once
fs.mkdirSync(profile, { recursive: true });
fs.mkdirSync(indexed, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A label's `repos` (folders under arena/repos) are connected through the app's own folder picker.
let pick = null;
const folderPicker = Object.assign(Object.create(dialog), {
  showOpenDialog: async () => ({ canceled: !pick, filePaths: pick ? [pick] : [] }),
});
const start = (dir, extra = {}) =>
  startCopilot({
    electron: { app, BrowserWindow, screen, ipcMain, dialog: folderPicker, safeStorage },
    dir,
    logDir: dir,
    ui: false,
    ...extra,
  });

async function main() {
  const cache = installModelCache({
    dir: path.join(root, "copilot-logs/model-cache"),
    mode: opt("--models", "offline"),
    maxCost: Number(opt("--max-cost", 0.3)),
    log: console.log,
  });
  const calls = trackFetches();
  const env = { ...process.env, COPILOT_LOG: "1", COPILOT_SCREEN: "0" };
  delete env.ANTHROPIC_API_KEY; // one provider, cached and capped
  env.COPILOT_AGENT = argv.includes("--agent") ? "1" : "0";
  env.OPENROUTER_API_KEY ||= "sk-or-offline";

  // The project: this meeting's own files, or a real project copied from the app without its meetings.
  if (label.docs || label.repos) {
    const db = path.join(indexed, "copilot.db");
    if (!fs.existsSync(path.join(indexed, "ready"))) {
      if (argv.includes("--index")) {
        const { copilot, invoke } = start(indexed, { env });
        const p = await invoke("project-create", label.project);
        const id = p.id ?? p;
        const docs = label.docs && path.join(arena, "docs", label.docs);
        const files =
          docs && fs.existsSync(docs) ? fs.readdirSync(docs).map((f) => path.join(docs, f)) : [];
        await invoke("project-add-paths", id, files);
        await invoke("project-active", id, true);
        const state = () => copilot.store.projects.files(id).map((f) => f.status);
        for (let i = 0; i < 180 && state().some((s) => !["ready", "failed", "error"].includes(s)); i++)
          await sleep(500);
        console.log(
          `${name}: indexed ${files.length} files: ${state().join(", ")}, $${cache.stats.spent.toFixed(4)}`
        );
        const failed = state().some((s) => s !== "ready");
        copilot.close();
        if (failed) throw new Error(`${name}: some files were not indexed (try --models record)`);
        if (files.length || label.repos) fs.writeFileSync(path.join(indexed, "ready"), "");
      } else throw new Error(`${name} is not indexed (run with --index first)`);
      return;
    }
    const Database = require("better-sqlite3");
    const from = new Database(db, { readonly: true });
    await from.backup(path.join(profile, "copilot.db"));
    from.close();
  } else await snapshotProjects(profile);
  if (argv.includes("--index")) return;

  const rows = fs
    .readFileSync(path.join(arena, "meetings", `${name}.jsonl`), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const running = new Set();
  const real0 = Date.now();
  const t0 = Date.parse(label.date ?? "2026-11-09T10:00:00"); // the meeting's own day: cards reason about dates, and replays stay identical
  const clock = createMeetingClock({
    start: t0,
    busy: () => calls.active() > 0 || running.size > 0,
    background: calls.background,
  });
  const { copilot, invoke } = start(profile, {
    env,
    engineOptions: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer },
    settings: {
      screenWatch: false,
      endRecap: false,
      closingCard: false,
      userNames: label.names || "Abhishek",
    },
  });
  for (const p of await invoke("projects-list"))
    if (p.name.toLowerCase() === label.project.toLowerCase()) {
      await invoke("project-active", p.id, true);
      for (const repo of label.repos ?? []) {
        pick = path.join(arena, "repos", repo);
        const r = await invoke("code-repo-pick", p.id);
        if (!r.ok) throw new Error(`${repo}: ${r.error ?? "not connected"}`);
      }
    }

  const at = () => Math.round((clock.now() - t0) / 100) / 10;
  let line = 0;
  const cards = new Map();
  let ledger = []; // the Notes list: promises, decisions, open questions
  const send = copilot.window.send.bind(copilot.window);
  copilot.window.send = (ch, e) => {
    if (e?.type === "ledger") ledger = e.items;
    if (e?.type === "card_start") {
      running.add(e.id);
      cards.set(e.id, {
        id: e.id,
        t: at(),
        line,
        deliverable: e.deliverable,
        proactive: !!e.proactive,
        label: e.label,
        focus: e.focus,
      });
      if (e.replaces && cards.has(e.replaces)) cards.get(e.replaces).replacedBy = e.id;
    }
    if (["card_done", "card_error", "card_skip", "card_cancel"].includes(e?.type)) {
      running.delete(e.id);
      const c = cards.get(e.id);
      if (c)
        Object.assign(c, {
          status: e.type.slice(5),
          doneAt: at(),
          title: e.title,
          body: e.body,
          confidence: e.confidence,
          why: e.reason ?? e.message,
          firstWordsMs: e.timing?.firstVisibleMs,
          files: e.files,
        });
    }
    return send(ch, e);
  };
  copilot.begin();
  const events = rows.map((r) => ({
    at: t0 + r.t * 1000,
    run() {
      line++;
      copilot.onFinal({
        text: r.text,
        source: r.source,
        speaker: r.speaker,
        timestamp: clock.now(),
      });
    },
  }));
  // A live call shows a partial from when the line begins, which is how the copilot knows someone is speaking.
  rows.forEach((r, i) => {
    const words = r.text.split(/\s+/);
    const began = Math.max(i ? rows[i - 1].t + 0.05 : 0, r.t - words.length / 2.75);
    // ... and grows every few seconds, which is how it knows the USER is already answering.
    for (let t = began; t < r.t - 0.4; t += 2.5)
      events.push({
        at: t0 + t * 1000,
        run: () =>
          copilot.onPartial({
            source: r.source,
            speaker: r.speaker,
            text: words.slice(0, Math.max(1, Math.round((t - began) * 2.75))).join(" "),
          }),
      });
  });
  if (argv.includes("--help"))
    for (const m of label.moments)
      events.push({ at: t0 + (m.t + 2) * 1000, run: () => void invoke("help", {}) });
  await clock.play(events, 25000);
  copilot.endSession();
  await sleep(300);
  for (let i = 0; i < 40 && calls.active() > 0; i++) await sleep(250); // the last read of the Notes list

  const dir = path.join(profile, "sessions");
  const newest = fs.readdirSync(dir).sort().at(-1);
  const keep = new Set([
    "decision",
    "guard",
    "interrupt",
    "interrupt_dropped",
    "gather",
    "plan",
    "context",
    "duplicate_guard",
    "help_start",
    "help_end",
    "answer_call",
    "card",
    "skip",
    "plan_error",
    "okf_route",
    "answer_error",
    "gather_error",
    "d1_error",
    "echo",
  ]);
  const trace = fs
    .readFileSync(path.join(dir, newest), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((r) => keep.has(r.type) || /error|skip/.test(r.type))
    .map((r) => ({ t: Math.round((Date.parse(r.at) - t0) / 100) / 10, ...r }));
  fs.writeFileSync(
    path.join(out, `${name}.json`),
    JSON.stringify(
      {
        name,
        spent: cache.stats.spent,
        calls: cache.stats.byKind,
        stats: copilot.stats?.(),
        cards: [...cards.values()],
        ledger,
        trace,
      },
      null,
      1
    )
  );
  const n = (f) => [...cards.values()].filter(f).length;
  console.log(
    `${name}: ${n((c) => c.status === "done" && !c.replacedBy)} cards, ${n((c) => c.status === "skip")} skipped, ${n((c) => c.status === "error")} errors, $${cache.stats.spent.toFixed(3)}, ${Math.round((Date.now() - real0) / 1000)} s`
  );
}

app.disableHardwareAcceleration();
app.setPath("userData", profile);
app.on("window-all-closed", () => {});
app.whenReady().then(() =>
  main().then(
    () => app.exit(0),
    (error) => {
      console.error(name, error);
      app.exit(1);
    }
  )
);
