// Reads a meeting for the simulator (scripts/copilot/meeting-sim.js) into one shape:
//   { name, segments: [{ t, source, speaker, text }], actions: [{ t, do, text }], expects: [...] }
// with every `t` in seconds from the start of the meeting as played.
//
// Accepted files:
//   - a session trace the app writes with COPILOT_LOG=1 (copilot-logs/sessions/*.jsonl): "segment" rows with `at`
//   - a scenario (test/copilot/fixtures/scenarios/*.jsonl): rows with `t` seconds, of type
//       segment  { source: "mic" | "system", speaker?, text }
//       action   { do: "help" | "ask" | "open" | "end", text? }    what the user does at that moment
//       expect   { ... }                                         what should happen (meeting-report.mjs checks it)
//   - an older meeting export (copilot-logs/older-meetings/*.json: { segments: [{ speaker, timestamp, text }] }),
//     "You" being the user, the rest the call
//
// Options: from / minutes (seconds window, in the original clock), maxGap (seconds: longer silences are cut so a
// pause in the recording doesn't hold the run up; 0 keeps them).
const fs = require("fs");
const path = require("path");

function parseRows(raw) {
  return raw
    .split("\n")
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

// An older meeting export: "You" carries another clock, so it sits just after the line before it.
function fromExport(meeting) {
  const rows = [];
  let last = 0;
  for (const seg of meeting.segments ?? []) {
    const text = String(seg.text ?? "")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    const you = seg.speaker === "You";
    const ts = typeof seg.timestamp === "number" ? seg.timestamp : NaN;
    const onClock = !you && ts >= last - 1 && ts < last + 3600;
    last = onClock ? Math.max(last, ts) : last + 0.4;
    const n = /(\d+)\s*$/.exec(seg.speaker ?? "")?.[1];
    rows.push({
      type: "segment",
      t: last,
      source: you ? "mic" : "system",
      speaker: you ? undefined : `system:${n ?? 1}`,
      text,
    });
  }
  return rows;
}

function loadMeeting(file, { from = 0, minutes = Infinity, maxGap = 20 } = {}) {
  const raw = fs.readFileSync(file, "utf8");
  let rows;
  if (/\.json$/i.test(file)) rows = fromExport(JSON.parse(raw));
  else {
    rows = parseRows(raw);
    const firstAt = rows.find((r) => r.type === "segment" && r.at)?.at;
    const t0 = firstAt ? Date.parse(firstAt) : 0;
    rows = rows
      .filter((r) => ["segment", "action", "expect"].includes(r.type))
      .map((r) => (typeof r.t === "number" ? r : { ...r, t: r.at ? (Date.parse(r.at) - t0) / 1000 : 0 }));
  }
  rows = rows
    .filter((r) => r.type !== "segment" || (typeof r.text === "string" && r.text.trim()))
    .sort((a, b) => a.t - b.t);

  const end = from + minutes * 60;
  rows = rows.filter((r) => r.t >= from && r.t <= end);
  // Cut long silences: every later row moves up by the part of a gap above maxGap.
  let cut = 0;
  let prev = null;
  const out = [];
  for (const r of rows) {
    const t = r.t - from;
    if (maxGap > 0 && prev != null && t - prev > maxGap) cut += t - prev - maxGap;
    prev = t;
    out.push({ ...r, t: Math.round((t - cut) * 1000) / 1000 });
  }
  const pick = (type) => out.filter((r) => r.type === type);
  return {
    name: path.basename(file).replace(/\.(jsonl|json)$/i, ""),
    segments: pick("segment").map((r) => ({
      t: r.t,
      source: r.source === "mic" ? "mic" : "system",
      speaker: r.speaker,
      text: r.text.trim(),
    })),
    actions: pick("action").map(({ t, do: what, text }) => ({ t, do: what, ...(text ? { text } : {}) })),
    expects: pick("expect").map(({ type, at, ...e }) => e),
  };
}

// "2:30" or "150" -> 150 seconds
const parseTime = (s) => {
  const parts = String(s).trim().split(":").map(Number);
  return parts.reduce((acc, n) => acc * 60 + n, 0);
};

module.exports = { loadMeeting, parseTime };
