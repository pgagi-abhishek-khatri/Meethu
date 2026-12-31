// D1's two screen questions, asked by the screen scout (main/screenScout.js) beside the card decider:
//   buildLookCheck   text only: would a look at the screen help with what is being said? (no screenshot yet)
//   buildScreenJudge with the screenshot: is it relevant, is it private, how fast to keep looking, does the USER
//                    need help with it right now?
// interpretScreenJudge fails closed: anything unreadable means "not relevant, do not hand on".
const { buildDecisionState } = require("./buildState");

const SCREEN_LIMITS = { relevantMin: 0.6, sensitiveMax: 0.4 };

const LOOK_QUESTION =
  "Is there at least an even chance that seeing the USER's screen right now would help the assistant understand or respond to new_text? YES when someone shares, presents or demos something on screen, walks through a design, slide, page, app, dashboard, chart, document or code, points at what is visible ('as you can see', 'this button', 'scroll down', 'next slide'), asks for feedback on what is shown, or the USER is using an app and needs directions. NO when the talk needs no screen: small talk, logistics, people, plans or decisions spoken in full.";

// Small state: the screen questions need the last few lines, not the meeting.
const stateOf = (input, cfg, screenLine) => ({
  ...buildDecisionState(input, {
    ...cfg,
    maxContextTurns: 4,
    budget: { ...cfg.budget, context: 600, summary: 300 },
  }),
  ...(screenLine ? { screen: screenLine } : {}),
});

function buildLookCheck(input, cfg, screenLine = "") {
  return {
    state: stateOf(input, cfg, screenLine),
    questions: { look: { type: "noul", instructions: LOOK_QUESTION } },
  };
}

function interpretLookCheck(answers) {
  const p = answers?.look?.noul;
  return typeof p === "number" ? p : null;
}

function buildScreenJudge(input, imageDataUrl, cfg, screenLine = "") {
  return {
    state: stateOf(input, cfg, screenLine),
    images: [imageDataUrl],
    questions: {
      relevant: {
        type: "noul",
        instructions:
          "Does the image show something the conversation (new_text, context) is about or that would help the USER follow or respond to it, such as a shared slide, design, app screen, page, chart, document or code?",
      },
      sensitive: {
        type: "noul",
        instructions:
          "Does the image show private information that should not be sent to a cloud service, such as passwords, banking or card details, private messages, medical data or personal documents?",
      },
      pace: {
        type: "choice",
        instructions: "How should the assistant keep watching the screen?",
        criteria: {
          stop: "Nothing on the screen matters to the conversation: stop looking.",
          slow: "The screen matters but is fairly still (a slide, document, design or page being discussed): look again in a while.",
          fast: "Someone is moving through the screen right now (scrolling, clicking, demoing, switching slides or screens): look again in a few seconds.",
        },
      },
      help: {
        type: "noul",
        instructions:
          "Does the image show something the USER would clearly want help with right now, even if nobody says it: an error message, a form or setting they seem stuck on, or a design or page they were asked to give feedback on?",
      },
    },
  };
}

function interpretScreenJudge(answers, limits = SCREEN_LIMITS) {
  const relevant = answers?.relevant?.noul;
  const sensitive = answers?.sensitive?.noul;
  if (typeof relevant !== "number" || typeof sensitive !== "number") return null;
  const pace = ["stop", "slow", "fast"].includes(answers?.pace?.choice)
    ? answers.pace.choice
    : "slow";
  const help = typeof answers?.help?.noul === "number" ? answers.help.noul : 0;
  return {
    relevant: relevant >= limits.relevantMin,
    sensitive: sensitive > limits.sensitiveMax,
    pace,
    help,
    p: { relevant, sensitive, help },
  };
}

module.exports = {
  buildLookCheck,
  interpretLookCheck,
  buildScreenJudge,
  interpretScreenJudge,
  SCREEN_LIMITS,
  LOOK_QUESTION,
};
