// Everything tunable about the project-file search, in one place. Numbers were checked against OpenRouter
// (docs/copilot/RAG_PLAN.md): batch of 100 inputs, audio embedding up to ~180 s, video up to ~120 s.
const MB = 1024 * 1024;

const RAG = {
  embedModel: "google/gemini-embedding-2",
  analysisModel: "google/gemini-3.8-flash",
  queryModel: "google/gemma-4-31b-it:nitro", // writes the search queries for every card that searches the files
  // Fast cards wait at most 700 ms for the written queries (measured: the writer takes p50 ~620 ms, p90 ~950 ms), then
  // search with the moment's own vector and keywords; deep ones always wait (null). Lower it once the writer starts
  // alongside D1 (docs/copilot/LATENCY_1S_PLAN.md, Phase 2).
  // The fast path no longer calls the model when queryRewrite.js produced enough terms; this wait only applies when it
  // did not. Deep waits at most this long (it used to wait up to queryTimeoutMs).
  queryWaitMs: { fast: 700, deep: 1500 },
  fastQueryModel: false, // true: the fast path waits for the query model again and skips the deterministic rewrite
  queryTimeoutMs: 10000, // the query model's own network timeout: a hung call fails, the card searches without it
  // A live question's embedding: a hung connection is cut off at this long and retried once, quickly, so the vector
  // search still lands inside the search's own wait (embedWaitMs). Files keep the patient defaults.
  queryEmbedTimeoutMs: 1500,
  dims: 768, // Matryoshka cut of the 3072 default: 4x smaller, same quality for this size of corpus
  embedBatch: 100, // API maximum per request
  embedConcurrency: 4,
  analysisConcurrency: 6, // calls to the reading model at once, across files
  filesAtOnce: 4,
  pdfPages: 12, // a PDF is read in parts of this many pages, side by side
  // text chunks
  chunkChars: 900,
  chunkOverlap: 120,
  minChunkChars: 160,
  // media windows (seconds)
  audioWindow: 60,
  audioOverlap: 10,
  videoWindow: 30,
  videoOverlap: 0,
  partSeconds: 600, // one analysis call reads this much audio/video
  mediaEmbedMinutes: 5, // per file: native audio/video embedding stops after this much, the rest is embedded as text (video costs ~$4/hour to embed)
  // retrieval
  fast: { k: 8, chars: 6000 }, // was 5 / 2800: live answers missed facts one passage further down (moment-score, 2026-12)
  wholeChars: 24_000, // a project this small is given whole to a live answer: no search to miss anything, and ~2 s sooner
  deep: { k: 10, chars: 7000 },
  rerankPool: 24, // this many close matches are ranked again by the words asked for, before the cut to k
  floor: 0.58, // measured: relevant passages score 0.60-0.80, unrelated ones in the same domain 0.48-0.60
  margin: 0.05, // and a passage this far under the best one is not about the same thing
  newerSlack: 0.04, // a newer document's best match is shown beside an older one's down to floor - this
  autoScore: 0.69, // an unasked look at the files needs a match this close
  keywordFloor: 0.5, // an exact-word hit still needs at least this much closeness in meaning
  strongKeyword: 3, // an exact-term match this far from the top still counts without the embedding
  scoreKeywordHits: true, // keyword-only hits get their cosine from the query vectors instead of being dropped
  embedWritten: false, // embed the written queries too (one more embedding round trip) or use them for keyword search only
  embedNearMs: 600, // a planned question's own vector may take this long; then the vector of the words as spoken, already here, stands in
  embedGraceMs: 300, // how long the moment's vector may still take once the query model has settled
  writtenWeight: 0.7, // a written query's lists count this much in the fusion against the moment's own
  catalogFiles: 12,
  catalogChars: 420,
  catalogBudget: 1800, // characters of the summary catalog in the answer prompt
  summaryPartChars: 24_000,
  summaryMinWords: 60,
  summaryMaxWords: 350,
  summaryMaxChars: 2500,
  // "summary": one short line per file (legacy mode). "profile": each reader gets its slice of the
  // file profiles (profile.js), dynamically scaled by document size. COPILOT_CATALOG overrides it.
  catalogMode: "profile",
  profileBudget: { decider: 4000, answer: 6000, writer: 1600, floor: 300 },
  queryCache: 64,
};

// kind -> limits. `maxChars` caps what gets indexed from text; `maxSeconds` caps media length.
const PROJECT_LIMITS = require("../config/projectLimits.json");

const LIMITS = {
  text: { maxBytes: 5 * MB, maxChars: 1_200_000 },
  code: { maxBytes: 10 * MB, maxChars: 2_000_000 },
  office: { maxBytes: 25 * MB, maxChars: 1_200_000 },
  pdf: { maxBytes: 25 * MB },
  image: { maxBytes: 10 * MB },
  audio: { maxBytes: 150 * MB, maxSeconds: 3 * 3600 },
  video: { maxBytes: 300 * MB, maxSeconds: 3600 },
  // Shared with the Projects page (src/copilot/config/projectLimits.json). retrieve.js scans every vector in
  // memory (20000 x 768 dims ~ 60 MB) and ingest embeds each passage through OpenRouter, so ~100 passages a
  // file across 200 files is the ceiling; files are copied into userData, which the byte cap bounds.
  project: {
    maxBytes: PROJECT_LIMITS.files.maxProjectMB * MB,
    maxChunks: 20000,
    maxFiles: PROJECT_LIMITS.files.maxPerProject,
  },
};

const EXT = {
  text: [
    ".txt",
    ".md",
    ".markdown",
    ".csv",
    ".tsv",
    ".json",
    ".log",
    ".yaml",
    ".yml",
    ".html",
    ".htm",
    ".xml",
    ".rtf",
  ],
  office: [".docx", ".pptx", ".xlsx"],
  code: [
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".ts",
    ".tsx",
    ".py",
    ".rs",
    ".go",
    ".c",
    ".cc",
    ".cxx",
    ".cpp",
    ".h",
    ".hh",
    ".hpp",
    ".swift",
    ".m",
    ".mm",
    ".kt",
    ".kts",
    ".java",
    ".cs",
    ".rb",
    ".php",
    ".dart",
    ".scala",
    ".ex",
    ".exs",
    ".vue",
    ".svelte",
    ".astro",
    ".sh",
    ".bash",
    ".sql",
  ],
  pdf: [".pdf"],
  image: [".png", ".jpg", ".jpeg", ".webp", ".gif"],
  audio: [".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac", ".opus"],
  video: [".mp4", ".mov", ".webm", ".mkv", ".m4v"],
};
const MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".opus": "audio/ogg",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".m4v": "video/mp4",
  ".pdf": "application/pdf",
};

const extOf = (name) => (String(name).match(/\.[^./\\]+$/)?.[0] ?? "").toLowerCase();

// -> "text" | "office" | "pdf" | "image" | "audio" | "video" | null (not supported)
function classify(name) {
  const e = extOf(name);
  for (const [kind, list] of Object.entries(EXT)) if (list.includes(e)) return kind;
  return null;
}

// A file over its limit is listed with the reason instead of being dropped silently.
function checkSize(kind, bytes) {
  const lim = LIMITS[kind];
  if (!lim) return { ok: false, reason: "This file type is not supported yet." };
  if (bytes > lim.maxBytes)
    return {
      ok: false,
      reason: `Too big: ${Math.round(bytes / MB)} MB, the limit for this type is ${Math.round(lim.maxBytes / MB)} MB.`,
    };
  if (bytes === 0) return { ok: false, reason: "The file is empty." };
  return { ok: true };
}

module.exports = { RAG, LIMITS, PROJECT_LIMITS, EXT, MIME, classify, checkSize, extOf, MB };
