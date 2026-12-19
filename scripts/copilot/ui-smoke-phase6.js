// Phase 6 check: opens the real copilot window with a fake model and takes screenshots of a grounded card, its
// evidence drawer, the scope selector and the meeting-intelligence view.
//   env -u ELECTRON_RUN_AS_NODE npx electron scripts/copilot/ui-smoke-phase6.js <outDir>   (needs `npm run build:renderer` first)
const { app, BrowserWindow, screen, ipcMain, dialog } = require("electron");
const fs = require("fs");
const os = require("os");
const path = require("path");

const root = path.join(__dirname, "..", "..");
const out = process.argv[2] || os.tmpdir();
app.disableHardwareAcceleration();

const PASSAGES =
  "[plans.md · p.1 · built]\nRefunds are paid within 14 days of the cancellation, with no questions asked on any plan.\n\n[other.md · Pricing]\nThe Gold plan costs 99 dollars per seat each month and is billed annually.";

app.whenReady().then(async () => {
  const { createCopilot } = require(path.join(root, "src/copilot/main/service"));
  const reply =
    "TITLE: Refund and plan\nCONFIDENCE: medium\n- Refunds are paid within **14 days**. [S1]\n- Gold costs **$99** per seat. [S2]\n- The upload limit is not in the files.\nNEED: deep(upload limit per file)";
  const main = ({ onDelta, signal }) =>
    new Promise((resolve) => {
      setTimeout(() => (onDelta(reply), resolve({ text: reply, sources: [], usage: null, firstTokenMs: 300, totalMs: 900 })), 300);
      signal.addEventListener("abort", () => resolve({ text: "", sources: [] }));
    });
  const rag = {
    hasIndex: () => true,
    catalog: () => "The USER's project files:\n- plans.md: plans and refunds\n- other.md: pricing",
    prefetch() {},
    log() {},
    retrieve: async () => ({
      text: PASSAGES,
      used: [
        { file: "plans.md", where: "p.1", score: 0.82 },
        { file: "other.md", where: "Pricing", score: 0.74 },
      ],
      skipped: null,
      ms: 20,
    }),
  };
  const memory = {
    recall: async () => 'Past meetings (newest first; earlier sessions, not this call):\n- 2026-11-24 "Acme kickoff": Go with the annual plan',
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-ui6-"));
  const copilot = createCopilot({
    dir,
    env: { OPENROUTER_API_KEY: "x" },
    electron: { app, BrowserWindow, screen, ipcMain, dialog, safeStorage: null },
    loadRenderer: (win, flag) => win.loadFile(path.join(root, "src/dist/index.html"), { query: { [flag]: "true" } }),
    setupAlwaysOnTop: () => {},
    engineOptions: {
      mainModel: main,
      rag,
      memory,
      llm: async () => ({ text: "s" }),
      client: { systemOne: async () => ({ answers: { asked_of_assistant: { type: "noul", noul: 0.05 } }, inputTokens: 1 }) },
    },
  });

  // Two past meetings with ledgers, so the intelligence view has something to show.
  const { store } = copilot;
  let t = 1_700_000_000_000;
  for (const [id, title, decision] of [["m1", "Acme kickoff", "Go with the annual plan"], ["m2", "Acme sync", "Use Google single sign on"]]) {
    store.startSession(id, title);
    store.endSession(id, "");
    store.memory.save(
      id,
      {
        summary: "Agreed on billing and sign-in.",
        decisions: [{ text: decision }],
        commitments: [{ text: "Send the revised contract by Friday" }],
        requirements: [{ text: "Single sign on with Google" }],
        openIssues: [{ text: "Who owns the data migration" }],
        topics: [],
      },
      {}
    );
    t += 86_400_000;
  }

  copilot.begin();
  await new Promise((r) => setTimeout(r, 2000));
  copilot.engine.ask({ text: "What did we decide last time about the refund and the plan?" });
  await new Promise((r) => setTimeout(r, 2500));
  const w = BrowserWindow.getAllWindows()[0];
  copilot.window.setMode("full");
  w.setSize(1180, 700);
  await new Promise((r) => setTimeout(r, 1200));
  const shot = async (name) => fs.writeFileSync(path.join(out, name), (await w.webContents.capturePage()).toPNG());
  const js = (code) => w.webContents.executeJavaScript(code);
  await shot("p6-card.png");
  await js(`[...document.querySelectorAll('button')].find(b=>/Evidence/.test(b.textContent))?.click()`);
  await new Promise((r) => setTimeout(r, 500));
  await shot("p6-evidence.png");
  console.log("scope options:", await js(`[...document.querySelectorAll('select option')].map(o=>o.value).join(',')`));
  console.log("badges:", await js(`[...document.querySelectorAll('ul[aria-label]')].map(u=>u.textContent).join('|')`));
  console.log("need line:", await js(`(document.body.innerText.match(/Needs a closer look[^\\n]*/)||[''])[0]`));
  console.log("tag leaked into text:", await js(`/\\[S\\d\\]/.test(document.body.innerText)`));
  await js(`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Context')?.click()`);
  await new Promise((r) => setTimeout(r, 900));
  await shot("p6-context.png");
  console.log("intelligence:", await js(`document.body.innerText.includes('What your last meetings left behind') && document.body.innerText.includes('Go with the annual plan')`));
  console.log("shots written to", out);
  app.exit(0);
});
