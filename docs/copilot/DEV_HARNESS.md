COPILOT: HOW TO RUN AND CHECK IT

Run: npm run dev (Node 24), start a meeting note recording with Soniox. The copilot window opens by itself
(Settings -> "Open this window when a meeting starts"). Hotkey to show/hide it: CommandOrControl+Alt+C (changeable in
the window's Settings). The copilot needs one OpenRouter key: type it in the window's Settings, or keep OPENROUTER_API_KEY in .env.
Without a key it only shows the transcript.

Window: tabs Copilot / Transcript / Context, gear = settings. Wider than 900 px = expanded layout (summary, main thread,
recents, custom threads). Click transcript lines then "Ask about this" to talk about them. Settings -> Debug lists D1's decisions.

Data: userData/copilot.db (meetings, transcript, cards, projects) and copilot-settings.json. Forget-after default 90 days.

Dev logs (they contain the transcript): COPILOT_DEV=1 or COPILOT_LOG=1 in .env writes copilot-logs/ in the repo
(copilot-decisions.jsonl; per-meeting traces in sessions/ with COPILOT_LOG=1). Optional env: COPILOT_QUIET, COPILOT_AI_MODEL,
COPILOT_SUMMARY_MODEL, COPILOT_DECISION_MODEL, COPILOT_MAIN=0 (simulated jobs).

Headless checks:
  node --test test/copilot/                       (engine, decision, answer, UI state; no database)
  node --import tsx --test test/copilot/copilotState.test.js
  ELECTRON_RUN_AS_NODE=1 npx electron --test test/copilot/store.test.js test/copilot/service.test.js   (needs the Electron-built better-sqlite3)
  npm run test:copilot            the whole copilot suite under Electron's runtime (sqlite suites included; `npm test` skips them)
  npm run test:copilot -- test/copilot/retrieve.test.js   just these files
  npm run validate:okf            the OKF bundle (hashes, front matter, feature registry, provenance)
  node scripts/copilot/retrieve-bench.js    retrieval latency on simulated network delays
  node scripts/copilot/code-search-eval.js --misses   recall@k / MRR of the code search on a labelled set
  node scripts/copilot/decision-eval.mjs --repeat 2 ; node scripts/copilot/dev-simulate.mjs --speed 1.5
  node scripts/copilot/answer-eval.mjs            (live main-model check, costs a few cents)
End-to-end replay of saved meetings (real D1 + main model, virtual clock, costs tokens): node scripts/copilot/replay-e2e.mjs <out.json> seg1.jsonl seg2.jsonl
UI screenshots with a fake engine: npm run build:renderer, then env -u ELECTRON_RUN_AS_NODE npx electron scripts/copilot/ui-smoke.js <outDir>

Meeting simulator (the real copilot service and window). Model calls go through a record/replay cache
(scripts/copilot/lib/modelCache.js, copilot-logs/model-cache): the default `--models offline` never reaches
OpenRouter (a moment never recorded gets a D1 503 and an [offline] card), `--models record --max-cost 0.3` pays once
per new moment, `--models live` skips the cache. Replays keep the recorded latency. Fill the cache from paid runs:
  node scripts/copilot/lib/modelCache.js seed copilot-logs/sim/<batch>/*
A prompt change misses the cache only for the calls it changes; record just those (a short --from/--minutes slice).
Prompt tuning without replaying meetings: snapshot the rules first (command at the top of
scripts/copilot/moment-bench.mjs), edit src/copilot/prompts/main.js, then
  node scripts/copilot/moment-bench.mjs copilot-logs/sim/<batch>/* --verdicts noise,wrong --max-cost 0.3
replays only the judged card moments whose prompt changed (about 3 cents each) and prints old -> new beside the
judge's verdict. The judge sees each card's project catalog and passages, so a fact from the files is not "invented".
--ids <run>/<card>,... benches chosen moments only. Include judged keep cards, not only noise: a stricter rule that
silences bad cards also silences good ones (2026-12, real2 batch: the PROACTIVE_CHECK gate took noise 5/5 to SKIP,
and a first wording also lost 4 of 9 keep cards until "conflicts with the files, even unasked" was added back).
  npm run sim:copilot -- --meeting test/copilot/fixtures/scenarios/client-call.jsonl [--ui] [--speed 2]
  npm run sim:copilot -- --meeting copilot-logs/sessions/<file>.jsonl --minutes 12 --project NORVO --help-at 7:03
  npm run sim:copilot:report -- <run dir> [--judge]      after-meeting report: report.md, metrics.json, judge.json
  npm run sim:copilot:batch [-- --speed 2]                every scenario, then one table; --set <json> for your own list
                                                          (copilot-logs/sim-set.json holds the real meetings, local only)
  Scenarios (test/copilot/fixtures/scenarios/*.jsonl): segment rows ({t, source, speaker, text}), action rows
  ({t, do: help|ask|open|end}) and expect rows ({t, within, card: any|unasked|help|none, match} or {help_end: reason}).
  A run writes events.jsonl (every window event, line and action with wall and meeting time), ui.jsonl and screens/
  (with --ui: dot/panel mode, badge, screenshots), sessions/ (engine trace: every D1 and model call). --project <name>
  snapshots the app's copilot.db with its meetings removed. A machine sleep marks the run INVALID; the batch runner
  holds systemd-inhibit.

## Scoring labelled meetings

The meetings, their files and labels are in `copilot-logs/arena` (not in git; sources in its `SOURCES.md`). A label file may
list `repos`: `moment-run.js` connects them through the app's own repository picker, so code lookup is tested too.
`--max-cost` is split equally between the meetings of a run: a long one that reaches its share stops halfway, so check
the last card's time before scoring it.

```
node scripts/copilot/answer-bench.mjs --run copilot-logs/arena/runs/<name> --efforts low --n 1 --moments client1/tracking,yeti/y4
node scripts/copilot/moment-score.mjs --set dev --out copilot-logs/arena/runs/<name> --models record --max-cost 0.3
node scripts/copilot/replay-cards.mjs --run copilot-logs/arena/runs/<name> --kind live --max-cost 0.1 --pay   # every card of a run again with today's prompts and model; without --pay it only prints the estimate
```

The API key pays only for the copilot's own calls; no model grades. Work from the saved replies of earlier runs first (each
`answer_call` in a run's trace holds the full prompt and reply). `answer-bench.mjs` then replays chosen moments of a
finished run with the current prompt, about $0.001 each on Haiku; without `--pay` it only prints the calls and the price,
and it stops at `--max-cost` (0.05). Read and grade the sheet it writes. `moment-score.mjs` plays whole meetings: it
writes `<out>/sheets/<name>.md`, you write `<out>/grades/<name>.json`, and `--grade-only` prints precision, recall and F1.
`replay-cards.mjs --body '<json>'` merges fields into every request (another provider order or effort).
The bench does not use the model cache, so every run is paid. Choose with the bench, confirm with whole meetings.

`moment-score.mjs` also prints questions that came too late (the USER was already answering), how many first words came
within 3 and 5 seconds (the clock runs in real time during card calls and fast during background ones: `lib/meetingClock.js`
recognises the background ones by their prompt, so check it after changing a summary prompt or model), and cards that were read for 5 s or more and then replaced. `moment-run.js` saves the Notes list as
`ledger`. Never put a phrase from a test meeting into a prompt as an example: it flatters that meeting's score.
