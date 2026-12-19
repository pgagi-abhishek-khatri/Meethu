// Real-model check of auto speaker sides: node scripts/copilot/roles-e2e.js [--real] [--synthetic]
// (key from .env or OPENROUTER_API_KEY). Replays lines at their real pace (session logs in copilot-logs/sessions) and
// scripted meetings with known sides; prints every change, the calls made and the final sides.
require("dotenv").config({ quiet: true });
const fs = require("fs");
const path = require("path");
const { createRoleDetector } = require("../../src/copilot/core/speakerRoles/detector");
const { createLiquidClient } = require("../../src/copilot/core/decision/liquidClient");
const { getDecisionEnv, DEFAULT_DECISION_CONFIG } = require("../../src/copilot/core/decision/config");
const { speakerLabel } = require("../../src/copilot/core/decision/buildState");

const base = createLiquidClient({ ...getDecisionEnv(process.env), timeoutMs: DEFAULT_DECISION_CONFIG.timeoutMs });
let calls = 0;
const client = { systemOne: (x) => (calls++, base.systemOne(x)) };

// Scripted meetings: [label, text], with the true sides. Times are 8 s apart.
const L = (label, text) => ({ label, text });
const SYN = {
  "vendor demo (2 vs 2)": {
    truth: { "OTHER-1": "team", "OTHER-2": "client", "OTHER-3": "client" },
    lines: [
      L("USER", "Hi everyone, thanks for joining. I have my colleague Priya with me, she leads our engineering."),
      L("OTHER-1", "Hi, yes, I built most of the reporting module we will show you today."),
      L("OTHER-2", "Great, thanks. We are mainly trying to see if this can replace our current Excel process."),
      L("OTHER-3", "And from the finance side I need to understand the pricing and how long rollout takes for us."),
      L("USER", "Sure. Priya, can you share your screen and walk them through the dashboard?"),
      L("OTHER-1", "Yes. So here is our dashboard. We pull your invoices every night and our matching engine flags mismatches."),
      L("OTHER-2", "How does it handle our vendors that send PDFs instead of CSV?"),
      L("OTHER-1", "We run OCR on the PDFs. In our pilots it gets about ninety seven percent of fields right."),
      L("OTHER-3", "What would this cost us for around two hundred users?"),
      L("USER", "For two hundred seats we would be at roughly forty thousand a year, and we include onboarding."),
      L("OTHER-2", "Our IT team will want to know about SSO and where the data is stored."),
      L("OTHER-1", "We support Okta and Azure AD, and we can host in your region."),
      L("OTHER-3", "Okay, send us a proposal and we will review it internally with our CFO."),
      L("USER", "Will do, we will have it to you by Friday."),
    ],
  },
  "client escalation (USER is the account manager)": {
    truth: { "OTHER-1": "client", "OTHER-2": "team" },
    lines: [
      L("OTHER-1", "This is the third time the sync has failed this month. Our sales team could not see any leads on Monday."),
      L("USER", "I am really sorry about that. I have Marco from our support engineering on the call."),
      L("OTHER-2", "Hi. We traced it to the token refresh on your Salesforce connection. We shipped a fix last night."),
      L("OTHER-1", "How do I know it will not happen again? I need something I can tell my VP."),
      L("OTHER-2", "We added an alert, so our on-call gets paged within five minutes if a sync stops."),
      L("USER", "And we will credit you one month for the disruption."),
      L("OTHER-1", "Okay. I also want a written root cause by Thursday."),
      L("OTHER-2", "I can write that up and send it to Anna by Wednesday evening."),
      L("OTHER-1", "Fine. And who do I call next time, directly?"),
      L("USER", "Call me directly, and Marco is your escalation contact on our side."),
      L("OTHER-2", "I will also share our status page so your team can subscribe."),
    ],
  },
  "internal standup (all team)": {
    truth: { "OTHER-1": "team", "OTHER-2": "team" },
    lines: [
      L("USER", "Okay quick standup. I finished the billing migration yesterday."),
      L("OTHER-1", "I am still on the onboarding flow, I should have a PR up today."),
      L("OTHER-2", "I fixed the flaky test in the payments suite and I am picking up the export bug next."),
      L("USER", "Nice. Any blockers?"),
      L("OTHER-1", "I need design to sign off on the empty state, I pinged them."),
      L("OTHER-2", "No blockers for me. Do we still demo to the client on Friday?"),
      L("USER", "Yes, we demo Friday, so let us freeze features Thursday."),
      L("OTHER-1", "Okay, I will make sure onboarding is in staging by Wednesday."),
      L("OTHER-2", "I will prepare the demo data set for our client then."),
      L("USER", "Great, thanks both."),
    ],
  },
  "interview (USER is candidate)": {
    truth: { "OTHER-1": "client", "OTHER-2": "client" },
    lines: [
      L("OTHER-1", "Thanks for coming in. I am the hiring manager, and this is Sam from our platform team."),
      L("OTHER-2", "Hi. I will ask a few system design questions later."),
      L("USER", "Thanks for having me. Happy to start wherever you like."),
      L("OTHER-1", "Tell us about a project where you had to scale a service quickly."),
      L("USER", "At my last job we went from ten thousand to a million users in three months, I led the move to queues."),
      L("OTHER-2", "How did you handle backpressure when the consumers fell behind?"),
      L("USER", "We used bounded queues and shed load on the low priority jobs first."),
      L("OTHER-2", "Okay. How would you design a rate limiter for our public API?"),
      L("USER", "I would start with a token bucket per key, stored in Redis."),
      L("OTHER-1", "We will get back to you within a week with next steps."),
    ],
  },
  "sales call, client speaks first, flip-prone": {
    truth: { "OTHER-1": "client", "OTHER-2": "client", "NEARBY-2": "team" },
    lines: [
      L("OTHER-1", "We are a logistics company with about four hundred trucks, and our dispatch is still on whiteboards."),
      L("OTHER-2", "I run operations. Our biggest pain is drivers calling in for every route change."),
      L("USER", "Got it. Our app pushes route changes straight to the driver's phone."),
      L("NEARBY-2", "And we integrate with the telematics boxes you already have in the trucks."),
      L("OTHER-1", "We use Samsara today. Does that work?"),
      L("NEARBY-2", "Yes, we have a native Samsara integration, it takes about a day to set up."),
      L("OTHER-2", "What happens when a driver has no signal?"),
      L("USER", "The app caches the route and syncs when the signal comes back."),
      L("OTHER-1", "We would want a pilot with twenty trucks first."),
      L("USER", "That works, we can run a thirty day pilot at no cost."),
      L("OTHER-2", "Send me the details and I will get our dispatchers on it."),
    ],
  },
};

async function replay(name, lines, times, truth) {
  calls = 0;
  let t = times[0];
  const d = createRoleDetector({ client, now: () => t });
  const trail = [];
  let changes = 0;
  for (let n = 1; n <= lines.length; n++) {
    t = times[n - 1];
    const r = await d.detect({ lines: lines.slice(0, n) });
    for (const c of r ?? []) {
      if (c.label === "USER") continue;
      changes++;
      trail.push(`${c.label}=${c.side}(${c.confidence.toFixed(2)})@${n}`);
    }
  }
  const got = d.roles();
  let line = `${name}\n   calls=${calls} changes=${changes} lines=${lines.length}\n   trail: ${trail.join("  ") || "-"}\n   final: ${JSON.stringify(got)}`;
  if (truth) {
    const keys = Object.keys(truth);
    const right = keys.filter((k) => got[k] === truth[k]).length;
    line += `\n   truth ${right}/${keys.length}${right < keys.length ? `  expected ${JSON.stringify(truth)}` : ""}`;
    return { line, right, total: keys.length };
  }
  return { line };
}

(async () => {
  const args = process.argv.slice(2);
  const real = !args.includes("--synthetic");
  const syn = !args.includes("--real");
  if (syn) {
    let right = 0, total = 0;
    for (const [name, m] of Object.entries(SYN)) {
      const r = await replay(name, m.lines, m.lines.map((_, i) => i * 8000), m.truth);
      console.log(r.line);
      right += r.right;
      total += r.total;
    }
    console.log(`\nscripted accuracy ${right}/${total}\n`);
  }
  if (real) {
    const dir = path.join(__dirname, "../../copilot-logs/sessions");
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
      const segs = fs
        .readFileSync(path.join(dir, f), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((e) => e?.type === "segment" && e.text);
      const others = new Set(segs.map(speakerLabel).filter((l) => l !== "USER"));
      if (segs.length < 30 || !others.size) continue;
      const lines = segs.map((s) => ({ label: speakerLabel(s), text: s.text }));
      const times = segs.map((s) => Date.parse(s.at));
      console.log((await replay(f, lines, times)).line);
    }
  }
})();
