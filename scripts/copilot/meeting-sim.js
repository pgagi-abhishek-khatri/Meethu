// Meeting simulator: plays a meeting into the real copilot, as the app would run it, and records everything.
//
//   saved transcript (or a scripted scenario) -> copilot service (real engine, real D1 + Sonnet on OpenRouter,
//   SQLite store on a throwaway profile) -> the real window when --ui (the built renderer)
//
// Lines arrive at their original times (scaled by --speed), and the engine runs on the same scaled clock, so the
// copilot's timers (cooldowns, Help's 45 s quiet, the guard's 6 s wait) keep their meaning. The user's part is
// scripted: Help presses, typed questions, opening the panel (action rows in the file, or --help-at / --ask).
// Model calls go through a record/replay cache (lib/modelCache.js): by default nothing reaches OpenRouter (a moment
// never recorded gets a 503 from D1 and an [offline] card). --models record pays once per new moment. Keep the machine awake (the batch runner holds systemd-inhibit); a stall is reported. Run under Electron:
//
//   npx electron scripts/copilot/meeting-sim.js --meeting <file> [options]
//   then: node scripts/copilot/meeting-report.mjs <out dir> [--judge]
//
// Options:
//   --meeting <file>     session trace (copilot-logs/sessions/*.jsonl), scenario (test/copilot/fixtures/scenarios),
//                        or an older meeting export (.json)
//   --from <m:ss>        start this far into the meeting (default 0)
//   --minutes <n>        play this many minutes (default all)
//   --speed <n>          play n times faster (default 1 = real time; 2-3 is fine for iterating, model latency then
//                        weighs n times more against the meeting)
//   --max-gap <s>        cut silences longer than this (default 20; 0 keeps them)
//   --help-at <m:ss,..>  press Help at these times (beside any action rows in the file)
//   --ask <m:ss=text>    type a question at that time (repeatable)
//   --help-via <how>     hotkey | ui (click the dot's Help chip or the panel button; default ui with --ui)
//   --ui                 open the real copilot window, poll what it shows, save screenshots (npm run build:renderer)
//   --project <name>     search this project's files, as indexed in the app: a snapshot of the app's copilot.db
//                        (--project-db <file>, default ~/.config/Meethu-development/copilot.db) with every saved
//                        meeting removed, so the replayed meeting can't find itself in "past meetings"
//   --settings <json>    copilot settings for the run, e.g. '{"panelSeconds":20,"web":false}'
//   --settle <s>         after the last line, wait this long (meeting seconds) before ending (default 30)
//   --out <dir>          default copilot-logs/sim/<meeting>-<time>
//   --models <mode>      offline (default: cache only, never pays) | record (cache, pay for misses, up to --max-cost)
//                        | live (no cache, every call paid)
//   --max-cost <usd>     with record: stop paying after this much (default 0.5); the rest runs offline
//   --cache <dir>        default copilot-logs/model-cache (fill it from paid runs: node scripts/copilot/lib/modelCache.js
//                        seed <run dirs...>)
//
// Writes to the out dir: meta.json (the plan as played), events.jsonl (every window event, every line fed, every
// action, with wall and meeting time), ui.jsonl (window mode, badge, cards as the window shows them), screens/,
// sessions/ (the engine's full trace: D1 requests and answers), session.json (the store's copy of the meeting).
const { app, BrowserWindow, screen, ipcMain, dialog, safeStorage } = require("electron");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { loadMeeting, parseTime } = require("./lib/meetingFile");
const { startCopilot, root } = require("./lib/startCopilot");
const { snapshotProjects } = require("./lib/snapshotProjects");
const { installModelCache } = require("./lib/modelCache");

require("dotenv").config({ path: path.join(root, ".env"), quiet: true });

function parseArgs(argv) {
  const o = { models: "offline", maxCost: 0.5, from: 0, minutes: Infinity, speed: 1, maxGap: 20, helpAt: [], asks: [], settle: 30, settings: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--meeting") o.meeting = next();
    else if (a === "--from") o.from = parseTime(next());
    else if (a === "--minutes") o.minutes = Number(next()) || Infinity;
    else if (a === "--speed") o.speed = Math.max(0.25, Math.min(10, Number(next()) || 1));
    else if (a === "--max-gap") o.maxGap = Math.max(0, Number(next()) || 0);
    else if (a === "--help-at") o.helpAt.push(...next().split(",").filter(Boolean).map(parseTime));
    else if (a === "--ask") {
      const [t, ...q] = next().split("=");
      o.asks.push({ t: parseTime(t), text: q.join("=") });
    } else if (a === "--help-via") o.helpVia = next();
    else if (a === "--ui") o.ui = true;
    else if (a === "--settings") o.settings = JSON.parse(next());
    else if (a === "--project") o.project = next();
    else if (a === "--project-db") o.projectDb = next();
    else if (a === "--settle") o.settle = Math.max(0, Number(next()) || 0);
    else if (a === "--out") o.out = next();
    else if (a === "--models") o.models = next();
    else if (a === "--max-cost") o.maxCost = Math.max(0, Number(next()) || 0);
    else if (a === "--cache") o.cache = next();
    else if (a === "-h" || a === "--help") o.usage = true;
  }
  o.helpVia ??= o.ui ? "ui" : "hotkey";
  return o;
}
const scriptIndex = process.argv.findIndex((a) => a.endsWith("meeting-sim.js"));
const args = parseArgs(process.argv.slice(scriptIndex + 1));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (args.usage || !args.meeting) {
    console.log(
      fs
        .readFileSync(__filename, "utf8")
        .split("\n")
        .filter((l) => l.startsWith("//"))
        .join("\n")
    );
    return args.usage ? 0 : 2;
  }
  if (!["offline", "record", "live"].includes(args.models)) {
    console.error("--models is offline, record or live");
    return 2;
  }
  if (!process.env.OPENROUTER_API_KEY) {
    if (args.models !== "offline") {
      console.error("OPENROUTER_API_KEY is not set (.env)");
      return 2;
    }
    process.env.OPENROUTER_API_KEY = "sk-or-offline"; // never sent: offline answers every call from the cache
  }
  const misses = []; // written to model-misses.jsonl: the calls no recording answered
  const cache = installModelCache({
    dir: path.resolve(args.cache || path.join(root, "copilot-logs", "model-cache")),
    mode: args.models,
    maxCost: args.maxCost,
    log: (m) => console.log(m),
    onMiss: (m) => misses.push(m),
  });
  if (args.ui && !fs.existsSync(path.join(root, "src/dist/index.html"))) {
    console.error("Run npm run build:renderer first (--ui loads the built window).");
    return 2;
  }
  const meeting = loadMeeting(path.resolve(args.meeting), args);
  if (!meeting.segments.length) {
    console.error("No transcript lines in that range.");
    return 2;
  }
  const actions = [
    ...meeting.actions,
    ...args.helpAt.map((t) => ({ t: t - args.from, do: "help" })),
    ...args.asks.map((a) => ({ t: a.t - args.from, do: "ask", text: a.text })),
  ].sort((a, b) => a.t - b.t);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const outDir = path.resolve(args.out || path.join(root, "copilot-logs", "sim", `${meeting.name}-${stamp}`));
  fs.mkdirSync(path.join(outDir, "screens"), { recursive: true });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-sim-"));

  // The meeting clock: wall time scaled by --speed, shared by the feed and the engine.
  const W0 = Date.now();
  const speed = args.speed;
  const now = () => W0 + (Date.now() - W0) * speed;
  const meetingT = () => (now() - W0) / 1000; // seconds into the meeting
  const engineOptions = {
    now,
    setTimer: (fn, ms) => setTimeout(fn, Math.max(0, ms) / speed),
    clearTimer: (t) => clearTimeout(t),
  };

  const events = fs.createWriteStream(path.join(outDir, "events.jsonl"));
  const uiLog = fs.createWriteStream(path.join(outDir, "ui.jsonl"));
  const record = (stream, row) =>
    stream.write(JSON.stringify({ w: Date.now() - W0, t: Math.round(meetingT() * 10) / 10, ...row }) + "\n");

  const settings = {
    screenWatch: false, // the simulator has no meeting screen; never capture this desktop
    panelSeconds: 60,
    ...args.settings,
  };
  const meta = {
    meeting: path.resolve(args.meeting),
    name: meeting.name,
    startedAt: new Date(W0).toISOString(),
    speed,
    from: args.from,
    maxGap: args.maxGap,
    ui: !!args.ui,
    helpVia: args.helpVia,
    settings,
    models: {
      main: process.env.COPILOT_AI_MODEL || "default",
      decider: process.env.COPILOT_DECISION_MODEL || "default",
    },
    modelCalls: { mode: args.models, maxCost: args.maxCost },
    segments: meeting.segments,
    actions,
    expects: meeting.expects,
  };
  fs.writeFileSync(path.join(outDir, "meta.json"), JSON.stringify(meta, null, 1));

  if (args.project) await snapshotProjects(profile, args.projectDb);
  const { copilot, invoke, listeners } = startCopilot({
    electron: { app, BrowserWindow, screen, ipcMain, dialog, safeStorage },
    dir: profile,
    logDir: outDir,
    ui: args.ui,
    env: { ...process.env, COPILOT_LOG: "1", COPILOT_SCREEN: "0" },
    engineOptions,
    settings,
  });

  if (args.project) {
    const projects = await invoke("projects-list");
    for (const p of projects) await invoke("project-active", p.id, false);
    const p = projects.find((x) => x.name.toLowerCase() === args.project.toLowerCase());
    if (!p) throw new Error(`No project "${args.project}" (have: ${projects.map((x) => x.name).join(", ")})`);
    await invoke("project-active", p.id, true);
    meta.project = { name: p.name, files: copilot.store.projects.files(p.id).map((f) => f.name) };
    fs.writeFileSync(path.join(outDir, "meta.json"), JSON.stringify(meta, null, 1));
  }

  // Every event the window gets passes here first.
  const win = copilot.window;
  const send = win.send.bind(win);
  const seenUpdate = new Set();
  let lastCardAt = 0;
  win.send = (channel, e) => {
    if (channel === "copilot:event" && e && e.type !== "level" && e.type !== "partial") {
      // Only the first update of a card (when its words first show) is worth a row.
      const keep = e.type !== "card_update" || !seenUpdate.has(e.id);
      if (e.type === "card_update") seenUpdate.add(e.id);
      if (keep) record(events, { kind: "event", ev: e });
      if (e.type === "card_done" || (e.type === "help" && args.ui)) lastCardAt = Date.now();
    }
    return send(channel, e);
  };

  // ---- the window, as the user sees it ----
  const wc = () => {
    const c = win.webContents?.();
    return c && !c.isDestroyed() ? c : null;
  };
  const uiState = async () => {
    const c = wc();
    if (!c) return { open: false };
    const shown = await c.executeJavaScript("window.__copilotUi ?? null").catch(() => null);
    return { open: win.isOpen(), mode: win.mode(), ...(shown ?? {}) };
  };
  let shot = 0;
  const screenshot = async (why) => {
    const c = wc();
    if (!c) return;
    const bw = BrowserWindow.fromWebContents(c);
    if (!bw) return;
    // capturePage can hang on a window that never took focus (seen on Linux/XWayland): bounded, with the page's own
    // capture as the second try.
    const within = (p) => Promise.race([p, sleep(3000).then(() => null)]).catch(() => null);
    const img = (await within(bw.capturePage())) ?? (await within(c.capturePage()));
    if (!img) return void record(uiLog, { kind: "screenshot_error", why, error: "capture timed out", visible: bw.isVisible() });
    if (!img || img.isEmpty()) return void record(uiLog, { kind: "screenshot_error", why, error: "empty image", visible: bw.isVisible() });
    const name = `${String(++shot).padStart(3, "0")}-t${Math.round(meetingT())}-${why}.png`;
    fs.writeFileSync(path.join(outDir, "screens", name), img.toPNG());
    record(uiLog, { kind: "screenshot", file: name, why });
  };
  let lastUi = "";
  let uiTimer = null;
  if (args.ui) {
    uiTimer = setInterval(async () => {
      const s = await uiState();
      const key = JSON.stringify({ ...s, cards: (s.cards ?? []).map((c) => c.status) });
      if (key !== lastUi) {
        const prev = lastUi ? JSON.parse(lastUi) : {};
        lastUi = key;
        record(uiLog, { kind: "ui", ...s, cards: s.cards?.length ?? 0, cardsDone: (s.cards ?? []).filter((c) => c.status === "done").length });
        if (prev.mode !== s.mode || prev.badge !== s.badge || prev.help !== s.help) await screenshot(`${s.mode}-badge${s.badge ?? 0}${s.help ? "-help" : ""}`);
      }
      if (lastCardAt && Date.now() - lastCardAt > 1500) {
        lastCardAt = 0;
        await screenshot("card");
      }
    }, 1000);
  }

  // ---- what the user does ----
  const click = async (testid) => {
    const c = wc();
    if (!c) return false;
    return c
      .executeJavaScript(
        `(() => { const b = document.querySelector('[data-testid="${testid}"]'); if (!b) return false; b.click(); return true; })()`
      )
      .catch(() => false);
  };
  async function act(a) {
    let result;
    if (a.do === "help") {
      if (args.helpVia === "ui" && win.isOpen()) {
        result = (await click("orb-help")) ? "clicked dot Help" : (await click("panel-help")) ? "clicked panel Help" : null;
      }
      result ??= `hotkey: ${copilot.pressHelp()}`;
    } else if (a.do === "ask") {
      result = await invoke("ask", { text: a.text, threadId: "main" });
    } else if (a.do === "open") {
      result = args.ui && (await click("orb-open")) ? "clicked the dot" : (win.setMode?.("full"), "setMode full");
    } else if (a.do === "end") result = "end";
    record(events, { kind: "action", action: a, result });
    console.log(`  [${fmt(meetingT())}] >> ${a.do}${a.text ? `: ${a.text}` : ""} (${result})`);
  }

  // ---- play ----
  console.log(`Meeting: ${meeting.name} (${meeting.segments.length} lines, ${fmt(meeting.segments.at(-1).t)}) at ${speed}x`);
  console.log(`Out: ${outDir}`);
  copilot.begin();
  if (args.ui) {
    await sleep(1500);
    listeners.get("copilot:ready")?.({});
  }
  const timeline = [
    ...meeting.segments.map((s) => ({ ...s, kind: "segment" })),
    ...actions.map((a) => ({ ...a, kind: "action" })),
  ].sort((a, b) => a.t - b.t || (a.kind === "segment" ? -1 : 1));
  let ended = false;
  for (const item of timeline) {
    const wait = (item.t - meetingT()) * 1000 / speed;
    if (wait > 0) await sleep(wait);
    // The machine slept or froze: everything timed after this is wrong (the report marks the run invalid).
    const late = ((meetingT() - item.t) * 1000) / speed;
    if (late > 5000) {
      record(events, { kind: "stall", at: item.t, lateMs: Math.round(late) });
      console.log(`  !! the run stalled ${Math.round(late / 1000)} s (sleep or overload): timings after this are not valid`);
    }
    if (item.kind === "action") {
      if (item.do === "end") {
        ended = true;
        break;
      }
      await act(item);
      continue;
    }
    copilot.onPartial({ source: item.source, text: item.text });
    copilot.onFinal({ text: item.text, source: item.source, speaker: item.speaker, timestamp: now() });
    record(events, { kind: "segment", at: item.t, source: item.source, speaker: item.speaker, text: item.text });
    console.log(`  [${fmt(meetingT())}] ${item.source === "mic" ? "You " : "Them"}: ${item.text.slice(0, 110)}`);
  }
  if (!ended && args.settle) {
    console.log(`Settling ${args.settle} s…`);
    await sleep((args.settle * 1000) / speed);
  }

  // ---- end of the meeting: the recap, then the store's copy ----
  const sessionId = (await invoke("sessions-list"))[0]?.id;
  record(events, { kind: "action", action: { do: "end" } });
  copilot.endSession();
  const busy = () =>
    sessionId &&
    copilot.store.getSession(sessionId).cards.some((c) => ["queued", "running", "searching", "streaming"].includes(c.status));
  for (let i = 0; i < 90 && busy(); i++) await sleep(1000);
  await sleep(3000);
  if (args.ui) {
    await screenshot("ended");
    // a dot-only window closes itself 6 s after the recap is written (25 s while one is still being written)
    for (let i = 0; i < 35 && win.isOpen(); i++) await sleep(1000);
    record(uiLog, { kind: "ui", ...(await uiState()), cards: undefined, final: true });
  }
  clearInterval(uiTimer);
  if (sessionId) fs.writeFileSync(path.join(outDir, "session.json"), JSON.stringify(copilot.store.getSession(sessionId), null, 1));
  await new Promise((r) => events.end(r));
  await new Promise((r) => uiLog.end(r));
  copilot.close();
  meta.modelCalls.stats = cache.stats;
  fs.writeFileSync(path.join(outDir, "model-misses.jsonl"), misses.map((m) => JSON.stringify(m)).join("\n"));
  fs.writeFileSync(path.join(outDir, "meta.json"), JSON.stringify(meta, null, 1));
  const st = cache.stats;
  console.log(
    `\nModel calls (${args.models}): ${st.hits} replayed (${st.looseHits} from seeded traces), ${st.recorded} recorded, ` +
      `${st.offline} offline, $${st.spent.toFixed(3)} spent`
  );
  fs.rmSync(profile, { recursive: true, force: true });
  console.log(`\nDone. Report: node scripts/copilot/meeting-report.mjs ${path.relative(process.cwd(), outDir)} [--judge]`);
  return 0;
}

function fmt(s) {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
}

if (!args.ui) app.disableHardwareAcceleration(); // the real window needs the GPU path the app uses, or it never shows
app.setPath("userData", fs.mkdtempSync(path.join(os.tmpdir(), "copilot-sim-app-")));
app.on("window-all-closed", () => {});
app.whenReady().then(async () => {
  let code = 1;
  try {
    code = await main();
  } catch (error) {
    console.error(error);
  }
  app.exit(code);
});
