// Which project a meeting belongs to, from the calendar event it is linked to. Pure.
// A project owns rules: `meet_url` (part of the Meet/Zoom link), `title` (part of the event title) and
// `domain` (the organizer's or an attendee's email domain). The strongest matching rule wins.
const SCORE = { meet_url: 3, title: 2, domain: 1 };

function linksOf(event) {
  const links = [event?.hangout_link];
  try {
    const data =
      typeof event?.conference_data === "string"
        ? JSON.parse(event.conference_data)
        : event?.conference_data;
    for (const e of data?.entryPoints ?? []) links.push(e?.uri);
  } catch {}
  return links.filter(Boolean).map(String);
}

const domainOf = (email) =>
  String(email ?? "")
    .split("@")[1]
    ?.trim()
    .toLowerCase() ?? "";

function matchProject(event, rules) {
  if (!event || !rules?.length) return null;
  const title = String(event.summary ?? "").toLowerCase();
  const links = linksOf(event).map((l) => l.toLowerCase());
  const domains = new Set([domainOf(event.organizer_email)].filter(Boolean));
  let best = null;
  for (const r of rules) {
    const p = String(r.pattern ?? "")
      .trim()
      .toLowerCase();
    if (!p) continue;
    const hit =
      r.kind === "title"
        ? title.includes(p)
        : r.kind === "meet_url"
          ? links.some((l) => l.includes(p))
          : r.kind === "domain"
            ? domains.has(p.replace(/^@/, ""))
            : false;
    const score = SCORE[r.kind] ?? 0;
    if (hit && (!best || score > best.score || (score === best.score && r.project_id < best.id)))
      best = { id: r.project_id, score };
  }
  return best?.id ?? null;
}

// What to remember when the user picks a project by hand for this meeting: the link if there is one
// (a recurring call keeps its link), else the title.
function rulesFromEvent(event) {
  if (!event) return [];
  const link = linksOf(event)[0];
  if (link) return [{ kind: "meet_url", pattern: link.replace(/^https?:\/\//, "").split("?")[0] }];
  const title = String(event.summary ?? "").trim();
  return title ? [{ kind: "title", pattern: title }] : [];
}

// No calendar rule matched: guess the project from what is being said. projects = [{ id, name, files: [{ name,
// summary }] }]. Content words of the transcript are scored against each project's name, file names and file
// summaries. A project is only suggested when it clearly leads (>= 2x the next, and >= 5 shared words). Pure.
const STOP = new Set(
  "about above after again also because been before being between both could does doing done each even from have having here into just like make many more most much only other over said same should some such than that their them then there these they this those through very want well were what when where which while will with would your yeah okay right think know going thing things need really actually basically".split(
    " "
  )
);
const wordsOf = (text) =>
  new Set(
    String(text ?? "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 4 && !STOP.has(w))
  );

function matchFromTranscript(segments, projects) {
  const heard = wordsOf((segments ?? []).map((s) => s.text).join(" "));
  const scored = (projects ?? []).map((p) => {
    const vocab = wordsOf(
      [p.name, ...(p.files ?? []).flatMap((f) => [f.name, f.summary])].join(" ")
    );
    const shared = [...heard].filter((w) => vocab.has(w));
    return { id: p.id, name: p.name, score: shared.length, shared };
  });
  scored.sort((a, b) => b.score - a.score);
  const [best, next] = scored;
  if (!best || best.score < 5 || (next && best.score < next.score * 2)) return null;
  return { id: best.id, name: best.name, score: best.score, shared: best.shared.slice(0, 12) };
}

module.exports = { matchProject, rulesFromEvent, matchFromTranscript };
