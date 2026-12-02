// Real-model check of Auto meeting type: node scripts/copilot/mode-e2e.js  (key from .env or OPENROUTER_API_KEY)
require("dotenv").config({ quiet: true });
const { createModeDetector } = require("../../src/copilot/core/meetingType/detector");
const { createLiquidClient } = require("../../src/copilot/core/decision/liquidClient");
const { getDecisionEnv, DEFAULT_DECISION_CONFIG } = require("../../src/copilot/core/decision/config");
const client = createLiquidClient({ ...getDecisionEnv(process.env), timeoutMs: DEFAULT_DECISION_CONFIG.timeoutMs });
const U = (t) => `USER: ${t}`, C = (t) => `OTHER-1: ${t}`;
const S = {
  general: [C("Hi, quick sync on where the dashboard work stands."), U("We finished the login screens last week and the reports page is about 70% done."), C("Great. Any blockers on your side?"), U("Just waiting on the API keys from your team."), C("I will send those today. Also can we move Thursday's call to Friday?"), U("Friday works.")],
  discovery: [U("Walk me through how you handle onboarding new clients today."), C("It is mostly spreadsheets and emails, honestly a mess."), U("What does that cost you per month, roughly?"), C("Hard to say, maybe two people half-time."), U("Who signs off on a new tool?"), C("That would be our COO and the finance head.")],
  pitch: [U("So what we built is an assistant that listens to your calls and drafts the follow-ups automatically."), C("Interesting, how is that different from what we have?"), U("Teams like yours cut follow-up time by about 60 percent, and I can show you the numbers."), C("Okay, go on."), U("Imagine every client call turning into a ready summary before you hang up.")],
  demo: [U("Let me share my screen. Here is the main dashboard."), C("Can you show how a report gets exported?"), U("Sure, I click Export here, pick the format."), C("Does it support scheduled exports?"), U("Let me go to the settings page and show you.")],
  defense: [C("Why did the model accuracy drop to 82 percent in March?"), U("Um, I think it was something with the data, I am not fully sure."), C("Can you explain the retraining pipeline and the drift monitoring approach?"), U("I am not that familiar with the technical side, I mostly handle the client coordination."), C("What about the F1 score on the minority class?"), U("I will have to check with the team on that.")],
  attack: [U("You said uptime is 99.99 percent. Where is that measured and over what period?"), C("Over the last year, from our status page."), U("Does that include planned maintenance windows? And what happens to my data if a region fails?"), C("Well, I would have to check the failover details."), U("So the claim is not backed by an SLA. What is the penalty when you miss it?")],
  negotiation: [C("Your price is 40 percent above the other vendor. We need a discount."), U("I can look at the number if we do a two-year commitment."), C("What is the best you can do on the annual fee? And payment terms of net 60."), U("If we do net 45 and include onboarding, I can drop the fee by ten percent."), C("We need fifteen percent or we walk.")],
  objections: [C("Honestly I am worried about the security of putting our data in a third party tool."), U("That is a fair concern."), C("And our team is already overloaded, they will not adopt another tool. We tried before and it failed."), U("What happened last time?"), C("Nobody used it after the first month. I am not convinced this is different.")],
  escalation: [C("This is the third outage this month and our customers are furious. This is unacceptable."), U("I understand, and I am sorry. Let me take ownership of this."), C("I want a root cause and a written plan by tomorrow, otherwise we escalate to your CEO."), U("You will have it by end of day tomorrow.")],
};
const FLOW = [
  ["general", S.general.slice(0, 4)],
  ["pitch", S.pitch],
  ["objections", S.objections],
  ["negotiation", S.negotiation],
];
const expect = { general: ["general"], discovery: ["discovery"], pitch: ["pitch"], demo: ["demo"], defense: ["defense"], attack: ["attack"], negotiation: ["negotiation"], objections: ["objections"], escalation: ["escalation"] };

(async () => {
  let ok = 0;
  for (const [name, ls] of Object.entries(S)) {
    const d = createModeDetector({ client, cfg: { minGapMs: 0, minFinals: 5, everyFinals: 1 } });
    // Feed the way the engine would: a reading after enough lines, then again as lines come in; judge the final type.
    const seen = [];
    for (let n = 1; n <= ls.length; n++) {
      const r = await d.detect({ lines: ls.slice(0, n), finals: n });
      if (r) seen.push(`${r.mode}${r.changed ? "*" : ""}(${r.confidence})`);
    }
    // a single strong read of the full scene, ignoring the hysteresis, shows what the model thinks
    const raw = await createModeDetector({ client, cfg: { minGapMs: 0, sureAt: 0, minFinals: 3 } }).detect({ lines: ls, finals: ls.length });
    const good = expect[name].includes(raw?.mode);
    ok += good;
    console.log(`${good ? "OK " : "XX "} ${name.padEnd(11)} engine=${d.mode.padEnd(11)} fullScene=${raw?.mode}(${raw?.confidence}) why="${raw?.why}"  trail=${seen.join(" ")}`);
  }
  console.log(`\nfull-scene accuracy ${ok}/${Object.keys(S).length}`);
  // A call that changes character: the type should follow, with no flapping.
  const d = createModeDetector({ client, cfg: { minGapMs: 0, everyFinals: 3, minFinals: 5 } });
  let all = [];
  const path = [];
  for (const [label, ls] of FLOW) {
    for (const l of ls) {
      all.push(l);
      const r = await d.detect({ lines: all, finals: all.length });
      if (r?.changed) path.push(`${r.mode}@${all.length}`);
    }
    console.log(`after "${label}" part -> ${d.mode}`);
  }
  console.log("switches:", path.join(" -> "));
})();
