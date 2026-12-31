// What the gatherer (agent/gather.js) can look things up with. Every tool is read-only and wraps a search the copilot
// already has; only the ones this meeting has are offered. A new source is one more entry here.
//   { name, description, params: { arg: { about, required?, list? } }, lane, timeoutMs?, run(args, { signal }) }
//   run -> { text, files?, fileRefs?, read?, commits? }; `lane` is the prompt block the text goes to.
const { speakerLabel, oneLine } = require("../core/decision/buildState");

const COMMON = new Set(
  "the and for with that this what when where who why how are was were will would can could does did has have had you your our they them their from about into there here not but any all is it in on of to do we my be".split(
    " "
  )
);
const words = (s) =>
  [
    ...new Set(
      String(s ?? "")
        .toLowerCase()
        .match(/[\p{L}\p{N}\p{M}]{2,}/gu) ?? []
    ),
  ].filter((w) => !COMMON.has(w));
// How many of the terms start a word of the text ("refund" finds "refunds", never "the" in "weather").
const hits = (text, terms) => {
  const own = words(text);
  return terms.filter((t) => own.some((w) => w.startsWith(t))).length;
};
const splitCamel = (s) => String(s ?? "").replace(/([a-z\d])([A-Z])/g, "$1 $2");

// The lines of this meeting that share the most words with the query, each with its neighbours, in order.
function searchTranscript(transcript, query, { top = 5, max = 3000 } = {}) {
  const terms = words(query);
  const ranked = transcript
    .map((s, i) => ({ i, n: hits(s.text, terms) }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n || b.i - a.i)
    .slice(0, top);
  const keep = new Set(ranked.flatMap(({ i }) => [i - 1, i, i + 1]));
  const lines = [];
  let last = -1;
  transcript.forEach((s, i) => {
    if (!keep.has(i)) return;
    if (last >= 0 && i > last + 1) lines.push("…");
    lines.push(`${speakerLabel(s)}: ${oneLine(s.text)}`);
    last = i;
  });
  return lines.length ? `[earlier in this meeting]\n${lines.join("\n").slice(0, max)}` : "";
}

// Part of one indexed file: the chunks around a page or around the best match for some words, else its start.
function readChunks(name, chunks, { find = "", page = "", max = 4000 } = {}) {
  const where = (c) => (c.meta.page != null ? `p.${c.meta.page}` : c.meta.heading || "");
  let from = 0;
  const p = Number(String(page).replace(/\D/g, ""));
  const terms = words(find);
  if (p)
    from = Math.max(
      0,
      chunks.findIndex((c) => Number(c.meta.page) === p)
    );
  else if (terms.length) {
    const scores = chunks.map((c) => hits(`${c.meta.heading ?? ""} ${c.text}`, terms));
    from = Math.max(0, scores.indexOf(Math.max(...scores)) - 1);
  }
  const parts = [];
  let used = 0;
  for (const c of chunks.slice(from)) {
    if (used && used + c.text.length > max) break;
    parts.push(`[${name}${where(c) ? ` · ${where(c)}` : ""}]\n${c.text}`);
    used += c.text.length;
  }
  return parts.join("\n\n").slice(0, max + 500);
}

// Line ranges of long files, chosen from their outlines ("name (kind): start-end") by the words asked about.
function rangesAbout(about) {
  const terms = words(splitCamel(about));
  return async (outlines) =>
    outlines.flatMap(({ file, outline }) =>
      String(outline ?? "")
        .split("\n")
        .map((l) => /^(.*): (\d+)-(\d+)$/.exec(l))
        .filter(Boolean)
        .map((m) => ({
          file,
          start: Number(m[2]),
          end: Number(m[3]),
          n: hits(splitCamel(m[1]), terms),
        }))
        .filter((r) => r.n > 0)
        .sort((a, b) => b.n - a.n)
        .slice(0, 2)
        .map(({ n, ...r }) => ({ ...r, end: Math.min(r.end, r.start + 119) }))
    );
}

function buildTools({
  rag,
  hasIndex,
  localCode,
  hasCode,
  memory,
  workspace,
  transcript = [],
  refsFromUsed,
}) {
  const tools = [];
  if (hasIndex) {
    tools.push({
      name: "search_docs",
      description:
        "Search the USER's project documents (plans, requirements, proposals, flows). Returns the best passages.",
      params: { query: { about: "what to find, at most 12 words", required: true } },
      lane: "docs",
      timeoutMs: 3200, // past the search's own 2.5 s wait for the embedding, so its keyword results still arrive
      run: async ({ query }) => {
        const r = await rag.retrieve({
          query,
          deep: false,
          why: "agent",
          minScore: 0,
          expand: null,
        });
        return {
          failed: r.failed,
          text: r.text,
          files: [...new Set(r.used.map((u) => u.file))],
          fileRefs: refsFromUsed(r.used),
        };
      },
    });
    if (rag.readDoc)
      tools.push({
        name: "read_doc",
        description: "Read more of ONE document whose name you know, around a page or some words.",
        params: {
          file: { about: "exact file name", required: true },
          find: { about: "words near the part you need" },
          page: { about: "page number" },
        },
        lane: "docs",
        run: async ({ file, find, page }) => {
          const doc = rag.readDoc(file);
          return doc
            ? {
                text: readChunks(doc.name, doc.chunks, { find, page }),
                files: [doc.name],
                fileRefs: [{ name: doc.name, fileId: doc.id }],
              }
            : { text: "" };
        },
      });
  }
  if (hasCode) {
    tools.push(
      {
        name: "read_code",
        description:
          "Read source files of the connected repository, picked by path from the file list. The best way to see whether something is built and how it works.",
        params: {
          files: { about: "1 to 4 exact paths from the list", required: true, list: 4 },
          about: { about: "function names or words to find in long files" },
        },
        lane: "code",
        run: async ({ files, about }) =>
          (await localCode.readPlanned(
            { files, commits: [] },
            { pickRanges: rangesAbout(about) }
          )) ?? {
            text: "",
          },
      },
      {
        name: "search_code",
        description: "Search the repository when you cannot tell the file from its path.",
        params: { query: { about: "feature, symbol, route or term", required: true } },
        lane: "code",
        run: async ({ query }) => (await localCode.search(query, { deep: false })) ?? { text: "" },
      },
      {
        name: "read_commits",
        description: "Read the diffs of recent commits, to see what changed lately.",
        params: {
          commits: {
            about: "1 to 2 short hashes from the recent commits list",
            required: true,
            list: 2,
          },
        },
        lane: "code",
        run: async ({ commits }) => {
          const shas = commits.filter((c) => /^[0-9a-f]{7,40}$/i.test(c));
          return shas.length
            ? ((await localCode.readPlanned({ files: [], commits: shas })) ?? { text: "" })
            : { text: "" };
        },
      }
    );
  }
  if (transcript.length > 30)
    tools.push({
      name: "search_this_meeting",
      description: "Find what was said earlier in THIS call, before the latest lines.",
      params: { query: { about: "names and key words that were spoken", required: true } },
      lane: "docs",
      run: async ({ query }) => ({ text: searchTranscript(transcript, query) }),
    });
  if (memory)
    tools.push({
      name: "past_meetings",
      description: "What was decided, promised or said in earlier meetings.",
      params: { query: { about: "what to recall", required: true } },
      lane: "meetings",
      run: async ({ query }) => ({ text: await memory.recall({ query }) }),
    });
  if (workspace?.ready?.())
    tools.push({
      name: "workspace",
      description:
        'The team\'s live PGAGI Workspace: tickets, milestones, team chat. Name a ticket key ("SIM-42") for its details; say "tickets" for the project\'s open tickets, "my tickets" for the USER\'s own, "messages" for the latest chat.',
      params: { query: { about: "what to look up", required: true } },
      lane: "workspace",
      timeoutMs: 4000,
      run: async ({ query }, { signal }) => ({
        text: (await workspace.lookup({ query, signal })).text,
      }),
    });
  // localCode names its text `passages`
  return tools.map((t) => ({
    ...t,
    run: async (args, ctx) => {
      const r = await t.run(args, ctx);
      return { ...r, text: r?.text ?? r?.passages ?? "" };
    },
  }));
}

module.exports = { buildTools, searchTranscript, readChunks, rangesAbout };
