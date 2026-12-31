// Silent live ledger: what others asked, conflicts, commitments, decisions. Never shows cards by itself.
// createLiveLedger({ llm, now, cfg, label }) -> { noteFinal, update, items, text, open, dismiss, finish }
const KINDS = ["ask", "conflict", "commitment", "decision"];
const DEFAULTS = { everyMs: 60000, minNew: 8, debounceMs: 5000, maxOpen: 12, maxLines: 60 };

const PROMPT = `You keep a private ledger of a live meeting for the USER (USER = the person you help; OTHER-n = everyone else; a teammate of the USER may be among them). Read the new transcript lines and the current ledger.
Return ONLY JSON: {"items":[{"id":"existing id or empty","kind":"ask|conflict|commitment|decision","text":"short plain sentence with the concrete details","quote":"exact words copied from the new lines","severity":"high|normal","status":"open|done"}]}
What goes in:
- decision: anything agreed or stated as how it will work (a rule, a flow step, who can do what, what is in or out of a phase). Capture each separately and concretely. These are the most important items: miss none.
- commitment: someone promised to do or send something ("we will add…", "I will share…"). Name who.
- conflict: two statements that clash on facts, numbers, dates, scope or phases, including the USER correcting a teammate, or something said to be later that the other side treats as needed now. severity high only when it affects scope, money or dates AND is still unresolved. A speaker fixing their own number, or a correction everyone accepts at once ("not 60,000, it's 6,000" "okay"), is not a conflict.
- ask: a question someone put to the USER's side that is still unanswered, or a figure, limit or document the USER's side must check or send after the call. Mark done once answered.
What stays out: unclear or garbled words, acronyms or names from speech-to-text ("what does S mean"), small talk, and anything you would have to guess. Never make an item about what a word means unless someone on the call asked it.
Rules: only what was clearly said; the quote must be copied verbatim from the new lines; keep ids of items already in the ledger and only update their status instead of repeating them; return only new or changed items.`;

const clip = (s, n) =>
  String(s ?? "")
    .trim()
    .slice(0, n);
const norm = (s) =>
  String(s ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N} ]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

function parse(text) {
  const m = /\{[\s\S]*\}/.exec(String(text ?? ""));
  if (!m) return null;
  try {
    const p = JSON.parse(m[0]);
    return Array.isArray(p.items) ? p.items : null;
  } catch {
    return null;
  }
}

function createLiveLedger({
  llm = null,
  now = Date.now,
  cfg = {},
  label = (s) => s.speaker ?? "?",
} = {}) {
  const c = { ...DEFAULTS, ...cfg };
  let items = [];
  let nextId = 0;
  let cursor = 0; // ids of transcript segments already read
  let lastAt = now();
  let failedAt = -Infinity;
  let running = null;
  let debounce = null;

  const lines = (tr) => tr.filter((x) => x.id > cursor && x.text);
  const haystack = (tr) => norm(tr.map((x) => x.text).join(" "));

  function merge(raw, tr) {
    const hay = haystack(tr);
    for (const r of raw) {
      const kind = KINDS.includes(r?.kind) ? r.kind : null;
      const text = clip(r?.text, 200);
      const quote = clip(r?.quote, 200);
      const prior =
        items.find((i) => i.id === r.id) ??
        (kind && text ? items.find((i) => i.kind === kind && norm(i.text) === norm(text)) : null);
      const status = r.status === "done" ? "done" : "open";
      if (prior) {
        // a known item only changes status; its quote is in older lines, not in these
        if (prior.status !== "dismissed") prior.status = status;
        continue;
      }
      if (!kind || !text || !quote) continue;
      if (!hay.includes(norm(quote))) continue; // a new item must quote real words from the meeting
      items.push({
        id: `L${++nextId}`,
        kind,
        text,
        quote,
        severity: r.severity === "high" ? "high" : "normal",
        status,
        at: now(),
      });
    }
  }

  async function update(tr, { force = false } = {}) {
    if (!llm) return null;
    if (running) return running;
    const fresh = lines(tr);
    if (!fresh.length) return null;
    if (
      !force &&
      (now() - failedAt < c.everyMs || (fresh.length < c.minNew && now() - lastAt < c.everyMs))
    )
      return null;
    const body = fresh
      .slice(-c.maxLines)
      .map((x) => `${label(x)}: ${x.text}`)
      .join("\n");
    const known = items
      .filter((i) => i.status !== "dismissed")
      .map((i) => `${i.id} [${i.kind}/${i.status}] ${i.text}`)
      .join("\n");
    const upTo = fresh.at(-1).id;
    running = (async () => {
      try {
        const r = await llm({
          messages: [
            { role: "system", content: PROMPT },
            { role: "user", content: `Ledger now:\n${known || "(empty)"}\n\nNew lines:\n${body}` },
          ],
        });
        const raw = parse(r?.text);
        if (!raw) {
          failedAt = now(); // back off: no call per line while the model misbehaves
          return null;
        }
        merge(raw, fresh);
        cursor = upTo;
        lastAt = now();
        return items;
      } catch {
        failedAt = now(); // back off, then retry the same lines
        return null;
      } finally {
        running = null;
      }
    })();
    return running;
  }

  return {
    update,
    // Call after each final: reads on cadence, and soon after a question from the others.
    noteFinal(tr, { question = false, onChange } = {}) {
      const go = (force) => update(tr, { force }).then((r) => r && onChange?.(items));
      if (question) {
        clearTimeout(debounce);
        debounce = setTimeout(() => go(true), c.debounceMs);
        debounce.unref?.();
      } else go(false);
    },
    // An item from outside the model (a question Guard held back). False when it is already listed.
    add({ kind, text, quote, severity = "normal" }) {
      if (!KINDS.includes(kind) || !text) return false;
      if (items.some((i) => i.kind === kind && norm(i.text) === norm(text))) return false;
      items.push({
        id: `L${++nextId}`,
        kind,
        text: clip(text, 200),
        quote: clip(quote ?? text, 200),
        severity,
        status: "open",
        at: now(),
      });
      return true;
    },
    items: () => items.map((i) => ({ ...i })),
    open: () => items.filter((i) => i.status === "open"),
    dismiss(id) {
      const i = items.find((x) => x.id === id);
      if (i) i.status = "dismissed";
      return !!i;
    },
    async finish(tr) {
      clearTimeout(debounce);
      await running;
      await update(tr, { force: true });
      return items;
    },
    stop() {
      clearTimeout(debounce);
    },
    // Compact block for the answer prompt.
    text() {
      return items
        .filter((i) => i.status === "open")
        .slice(-c.maxOpen) // the prompt gets the newest; the USER's list keeps every open promise
        .map((i) => `- (${i.kind}) ${i.text} — "${i.quote}"`)
        .join("\n");
    },
    load(saved = []) {
      for (const i of saved) if (i?.id && KINDS.includes(i.kind)) items.push({ ...i });
      nextId = items.length;
    },
  };
}

module.exports = { createLiveLedger };
