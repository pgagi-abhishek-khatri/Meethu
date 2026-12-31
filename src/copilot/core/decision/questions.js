// The questions asked of D1: ONE call per decision, a handful of questions. Everything else (how to
// answer, what to look up) is the main model's job once a card is worth making.
//   act                 does new_text carry substance about the subject?
//   chatter             is it only small talk or running the meeting? (card score = act x (1 - chatter))
//   asked_of_assistant  did the USER ask the assistant outright?
//   complete            is the last utterance a finished thought?
//   relation            (only with cards or running analyses) new need / already covered / replaces a job
//   kind                what to show
//   needs_*             what to gather (only the capabilities that are on)
// Anything the code knows exactly (switches, cooldowns, job ids) is never asked.
const { clip, oneLine } = require("./buildState");

const noul = (instructions) => ({ type: "noul", instructions });
const choice = (instructions, criteria) => ({ type: "choice", instructions, criteria });

// Ids come from our own stores, but they end up as option names the model sees.
const safeId = (id) =>
  String(id)
    .replace(/[^A-Za-z0-9_-]/g, "")
    .slice(0, 24);

// Order and wording measured on 461 labelled cards: the model picked talking_points for half of them when it
// was the first-listed "something for the USER to say"; explanation first, as the default for a speaker who is
// only describing something, lifted kind agreement from 40% to 85%.
const KINDS = {
  explanation:
    "Explains a term, product, feature, process or concept mentioned in new_text. The default when someone is describing or discussing something.",
  quick_answer:
    "Answers a question that was asked, or checks whether a stated fact, number, rule or claim is right.",
  talking_points:
    "Words for the USER to say. ONLY when someone asks the USER directly for their own opinion, answer or decision, using you, your or the USER's name.",
  diagram: "A diagram that beats words: a process, relationships, a comparison or a timeline.",
  document:
    "The USER asks to draft or write something: an email, write-up, minutes, plan or action items.",
};

const PROJECT_QUESTION =
  "Could the USER's project files (listed in project_files) contain facts that answer or inform new_text: the product, its flows, rules, numbers, names, plans, prices, contracts?";

const ASKED = noul(
  "Did the USER explicitly ask the assistant to look something up, check, explain, summarize or draft it?"
);

const userIs = (userNames, nearby = false) => {
  const names = String(userNames ?? "").trim();
  // Two people at one microphone answer together, and which of them is the USER is only a good guess.
  const side = nearby
    ? " NEARBY-n sits beside the USER and answers for the same side: a question to them counts as put to the USER."
    : "";
  return names
    ? `${side} The USER is called ${names} (speech-to-text often misspells names, so a close spelling counts): a line calling that name, or a question right after it, is put to the USER.`
    : side;
};

function buildQuestions(ctx) {
  const s = ctx.settings;
  const questions = {};
  const plan = { relation: {}, kinds: [], needs: [], askedRelation: false };

  if (ctx.running?.length || ctx.updatable?.length || ctx.hasCards) {
    plan.relation.new = { kind: "new" };
    plan.relation.covered = { kind: "covered" };
    plan.relation.reply = { kind: "reply" };
    const options = {
      new: "A need that no card or running analysis covers yet.",
      covered: "Already covered by a card or running analysis, even if worded differently.",
      reply:
        'Only someone answering, agreeing, or buying time ("okay, I\'m checking", "let me see"), or the USER saying out loud or explaining to the others what a card already says: it adds nothing to any question.',
    };
    // A running analysis, or a card shown a moment ago, can be redone when the same person goes on with the same
    // question after a pause: finishing it, correcting it, or narrowing it.
    const replaceable = (ctx.running ?? []).filter(
      (j) => !ctx.replaceable || ctx.replaceable.includes(j.id)
    );
    for (const job of [...replaceable, ...(ctx.updatable ?? [])]) {
      const id = safeId(job.id);
      options[`replace_${id}`] =
        `Finishes the question "${clip(oneLine(job.topic), 50)}" that was cut off mid-sentence, or corrects it ("sorry, I mean…"): redo that card. NOT for a follow-up or a related new question.`;
      plan.relation[`replace_${id}`] = { kind: "supersede", jobId: job.id };
    }
    plan.askedRelation = true;
    questions.relation = choice(
      "How does new_text relate to the cards and running analyses?",
      options
    );
  }

  // Inside the card cooldown with an analysis running only two things can still matter.
  if (ctx.updateCheck) {
    questions.asked_of_assistant = ASKED;
    return { questions, plan };
  }

  if (ctx.hasCards)
    questions.already_answered = noul(
      "Did a card in `cards` already answer the same need, in any wording?"
    );

  // Measured on 642 labelled real-meeting moments (scratch bench): one broad "is there substance" question
  // plus a separate "is it only chatter" question, multiplied in interpret(), beat one long yes/no list
  // (AUC 0.98 vs 0.86). Narrow per-type questions (question? term? decision?) scored worse.
  questions.act = noul(
    "Does new_text say something substantive about the meeting's subject: a question, fact, number, rule, requirement, plan, feature, process step, claim, term, decision, or a request to check or look something up? NO if it is only small talk, acknowledgements, running the meeting, a vague or rhetorical question, or a fragment too cut off to mean anything."
  );
  questions.chatter = noul(
    "Is new_text only small talk, greetings, thanks, acknowledgements, filler, or running the meeting itself (introductions, agenda, screen sharing, audio checks)?"
  );
  questions.answerable = noul(
    "Is new_text a question, claim, suggestion or requirement (something that should be considered, checked or tested) that an answer would resolve?"
  );
  questions.gap = noul(
    "Is key information the answer would depend on missing from new_text, summary and context?"
  );
  questions.asked_of_assistant = ASKED;
  // Who the question is for: a card is only worth making when it is the USER's side that has to answer.
  if (ctx.othersAsk)
    questions.waiting = noul(
      `Is somebody in new_text now waiting for the USER to answer, explain or decide something?${userIs(s.userNames, s.nearby)} NO when the question is put to another person by name, is rhetorical, is about running the call, or is already answered in new_text.`
    );
  questions.complete = noul("Is the last utterance a finished thought, not cut off mid-sentence?");

  const kinds = { ...KINDS };
  if (!s.diagrams) delete kinds.diagram;
  if (!s.documents) delete kinds.document;
  plan.kinds = Object.keys(kinds);
  questions.kind = choice("Which card helps most with new_text?", kinds);

  const needs = [
    [
      s.web,
      "needs_web",
      "web",
      "Does new_text rely on a fact about the outside world (a statistic, price, law, regulation, company, product, person or current event) that could be wrong and could be checked online?",
    ],
    [s.projectFiles, "needs_project", "project", PROJECT_QUESTION],
    [
      s.pastMeetings,
      "needs_past_meetings",
      "pastMeetings",
      "Does it depend on what was said or decided in an earlier meeting?",
    ],
    [
      s.screenshot,
      "needs_screenshot",
      "screenshot",
      "Does new_text depend on what is visible on the USER's screen, such as a slide, design (Figma), app screen, page, chart, code or document that it points at ('as you can see', 'this screen', 'this button', 'this number') or that someone asks for feedback on?",
    ],
  ];
  for (const [on, name, key, text] of needs) {
    if (!on) continue;
    questions[name] = noul(text);
    plan.needs.push({ name, key });
  }
  return { questions, plan };
}

// Guard mode: three questions about the newest line from another speaker. Only asked for a line the cheap
// pre-filter (transcript/addressed.js) already finds question-like.
function buildGuardQuestions(userNames = "", nearby = false) {
  const who = userIs(userNames, nearby);
  return {
    addressed: noul(
      `Is the newest line from another speaker in new_text a question that the USER personally is expected to answer now, with information, an explanation or a decision?${who} A request to show, share or scroll something on screen, a question to the whole room, or small talk is no.`
    ),
    answered: noul(
      "Has the USER, or the USER's teammate, already started answering that question or request?"
    ),
    stuck: noul(
      "Does the USER sound unsure, using filler words, saying they will check, or changing the subject?"
    ),
  };
}

// Help follow-up: while Help listens, the new lines are judged against the card already shown. One cheap call.
// card: the newest Help card; topic: the first one, what the USER asked help with (same_topic compares with it, so the
// topic can't drift card by card).
function buildHelpFollowQuestions(card = "", topic = card) {
  const earlier = String(card ?? "")
    .trim()
    .slice(0, 700);
  const first =
    String(topic ?? "")
      .trim()
      .slice(0, 700) || earlier;
  return {
    needs_new_card: noul(
      "Do the new lines from other speakers put a NEW question, request or decision to the USER that the earlier card below does not already cover, so the USER needs another card?\nEarlier card: " +
        earlier
    ),
    same_topic: noul(
      "Are the new lines from other speakers still about the same specific subject as the earlier card below (the same question, feature, price or plan)? Answer low when they moved on to a different subject, even with the same client or project, and when they say they are changing the topic.\nEarlier card: " +
        first
    ),
    makes_wrong: noul(
      "Did someone just state a fact (a changed number, date, requirement or decision) that contradicts what the earlier card below tells the USER, so saying the card now would be wrong? A new question, or more detail that fits the card, is not enough.\nEarlier card: " +
        earlier
    ),
  };
}

module.exports = {
  buildQuestions,
  buildGuardQuestions,
  buildHelpFollowQuestions,
  KINDS,
  PROJECT_QUESTION,
};
