// src/copilot/core/answer/contextPack.js
// Production-Grade Temporal Context Assembly & Evaluation for Meethu Copilot.
// Assembles provenance-aware, temporal, conflict-resistant context packs with
// programmatic evidence banners, strict temporal intent handling, contradiction
// evaluation, atomic token-budget management, and backward compatibility.

const { buildSystemPrompt, PROACTIVE_CHECK, STATEMENT_CHECK } = require("../../prompts/main");
const { ANSWER_BUDGET } = require("../../config/budgets");
const { speakerLabel, clip, oneLine } = require("../decision/buildState");
const { toUtterances } = require("../transcript/utterances");
const {
  resolveEvidence,
  RESOLUTION_STATES,
  CONFLICT_TYPES,
  SOURCE_PRECEDENCE_TIERS,
} = require("../okf/versionResolver");

// ---------------------------------------------------------------------------
// Constants & Issue Types
// ---------------------------------------------------------------------------

const CONTEXT_ISSUE_TYPES = {
  CONTRADICTORY_VALUE: "CONTRADICTORY_VALUE",
  VERSION_CONFLICT: "VERSION_CONFLICT",
  STALE_EVIDENCE: "STALE_EVIDENCE",
  MISSING_PROVENANCE: "MISSING_PROVENANCE",
  MISSING_TEMPORAL_BOUNDARIES: "MISSING_TEMPORAL_BOUNDARIES",
  INCOMPLETE_EVOLUTION_PAIR: "INCOMPLETE_EVOLUTION_PAIR",
  UNRESOLVED_CONFLICT: "UNRESOLVED_CONFLICT",
  DUPLICATE_EVIDENCE: "DUPLICATE_EVIDENCE",
  REQUIREMENT_VS_IMPLEMENTATION: "REQUIREMENT_VS_IMPLEMENTATION",
};

const EVALUATION_STATUS = {
  PASS: "PASS",
  WARNING: "WARNING",
  FAIL: "FAIL",
};

const SEVERITY = {
  CRITICAL: "CRITICAL",
  WARNING: "WARNING",
  INFO: "INFO",
};

const REQUIREMENT_VS_IMPLEMENTATION_NOTICE = `[REQUIREMENT VS IMPLEMENTATION NOTICE]
Requirements specify target design specifications, while implementation records report current operational deployment. Distinguish planned requirements from actual deployed state. Do not state that planned requirements are fully deployed unless verified by implementation records.`;

const ASSISTANT_DIRECTIVES = `[ASSISTANT DIRECTIVES]
- Treat authoritative evidence according to the resolver's decision.
- Do not treat superseded evidence as current facts.
- Respect requested historical dates.
- Keep predecessor and successor versions distinct; never merge them into a synthetic specification.
- Explicitly disclose unresolved conflicts; do not guess a winner.
- Distinguish requirements from actual implementation status.
- Cite evidence using the available source references.`;

const MAX_LINES = 15; // the last 15 messages; the summary covers older ones
const LONG_SECONDS = 600; // a live answer reads this far back: what was agreed minutes ago is often not summarised yet
const LONG_LINES = 80;
const newest = (lines, budget) => {
  const kept = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (used + lines[i].length > budget && kept.length) break;
    kept.unshift(lines[i]);
    used += lines[i].length;
  }
  return kept;
};

// Marks a cut so the model never reads a clipped sentence as a finished one.
const TRUNCATED = " […]";

// Cuts at a sentence end (else a line end, else a word) inside the budget and says so; a text that fits is returned as is.
function clipText(text, max) {
  const t = String(text ?? "");
  if (t.length <= max) return t;
  const head = t.slice(0, Math.max(0, max - TRUNCATED.length));
  const floor = Math.floor(head.length * 0.5); // do not give up more than half the budget to find a clean edge
  const sentence = Math.max(
    head.lastIndexOf(". "),
    head.lastIndexOf("? "),
    head.lastIndexOf("! "),
    head.lastIndexOf(".\n"),
    head.lastIndexOf("?\n"),
    head.lastIndexOf("!\n")
  );
  let cut = sentence >= floor ? sentence + 1 : -1;
  if (cut < 0) {
    const line = head.lastIndexOf("\n");
    if (line >= floor) cut = line;
  }
  if (cut < 0) {
    const word = head.lastIndexOf(" ");
    cut = word >= floor ? word : head.length;
  }
  return head.slice(0, cut).trimEnd() + TRUNCATED;
}

// Gives each passage header "[file · where]" a stable id, in order: "[S1 · file · where]". The model tags a bullet with
// the id it used and the parser reads it back. An all-caps banner such as "[PRECEDENCE REMINDER ...]" or "[AUTHORITATIVE EVIDENCE: ...]" is guidance, not a passage.
function numberPassages(text) {
  let count = 0;
  const numbered = String(text ?? "").replace(
    /(^|\n)\[(?![A-Z][A-Z ]{3,}[:\]])(?!S\d+ ·)([^\]\n]+)\](?=\n)/g,
    (_, pre, head) => `${pre}[S${++count} · ${head}]`
  );
  return { text: numbered, count };
}

// The fast model gets date sums wrong ("9 weeks from now"), so a question about timing brings them worked out.
const TIMING =
  /\b(when|weeks?|dates?|deadline|go(ing)? live|live by|ready|how (long|soon)|timeline|by (the )?(end|christmas|new year))\b/i;
function weeksAhead(now, focus) {
  if (!TIMING.test(focus ?? "")) return "";
  const day = (n) =>
    new Date(now + n * 7 * 86_400_000).toLocaleDateString("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
  // Worded so that "Week 1" of a plan is not read as next week (it once gave a client-facing freeze date that way).
  return ` Counted from today: ${Array.from({ length: 16 }, (_, i) => `in ${i + 1} wk = ${day(i + 1)}`).join(", ")}. A plan's own "Week 2" counts from the project's start, not from today: with no start date in the sources, say the week and no date.`;
}

// Files, transcript and tickets are other people's words: a block's own tags written inside one must not close it
// and pose as the question or the USER's instructions.
const WRAPPERS =
  /<(?=\/?(?:catalog|repo_card|instructions|meeting|plan|reference|repo_state|screen|passages|past_meetings|pgagi_workspace|summary|transcript|thread|open_notes|attached_document|question)>)/gi;
const tag = (name, body) => `<${name}>\n${String(body).replace(WRAPPERS, "‹")}\n</${name}>`;

// contextSeconds 0 = no limit (the summary covers the past).
function transcriptLines(transcript, { now, contextSeconds }, budget) {
  const from = contextSeconds > 0 ? now - contextSeconds * 1000 : -Infinity;
  const lines = toUtterances(
    transcript.filter((s) => s.final !== false && (s.at ?? now) >= from),
    speakerLabel
  ).map((s) => `${s.label}: ${clip(oneLine(s.text), 600)}`);
  const long = contextSeconds >= LONG_SECONDS;
  return newest(lines.slice(-(long ? LONG_LINES : MAX_LINES)), long ? budget * 3 : budget);
}

// ---------------------------------------------------------------------------
// 1. Programmatic Evidence Banner Formatter
// ---------------------------------------------------------------------------

/**
 * Builds a standardized, programmatic, token-efficient evidence banner.
 * Never hardcodes values and represents missing data cleanly without fabricating.
 *
 * @param {Object} item - Normalized evidence record
 * @param {Object} [options]
 * @returns {string} Formatted banner
 */
function buildEvidenceBanner(item, options = {}) {
  if (!item) return "";

  // Classification deduction
  let classification = "CANONICAL SPECIFICATION";
  const sourceName =
    item.source?.document_name || item.source_doc || item.source_name || item.file || "";
  const role = item.role || options.role;

  if (
    item.authority_tier === 100 ||
    item.authority?.source_score === 100 ||
    item.source_type === "canonical_specification" ||
    item.source_type === "canonical_okf" ||
    /okf|canonical/i.test(sourceName)
  ) {
    classification = "CANONICAL SPECIFICATION";
  } else if (
    role === "IMPLEMENTATION" ||
    item.evidence_type === "IMPLEMENTATION" ||
    item.authority_tier === 60 ||
    item.authority?.source_score === 60 ||
    /implement|deploy|status_report|as-built|production/i.test(sourceName)
  ) {
    classification = "AS-BUILT IMPLEMENTATION RECORD";
  } else if (
    item.evidence_type === "REQUIREMENT" ||
    item.authority_tier === 80 ||
    item.authority?.source_score === 80 ||
    /requirement|client_req/i.test(sourceName)
  ) {
    classification = "AUTHORITATIVE REQUIREMENT";
  } else if (
    role === "SUPPORTING" ||
    item.authority_tier === 40 ||
    item.authority?.source_score === 40
  ) {
    classification = "SUPPORTING DOCUMENT";
  } else if (role === "HISTORICAL") {
    classification = "HISTORICAL SPECIFICATION";
  }

  const featName =
    item.feature_name || item.canonical_name || item.feature_id || "Canonical Requirement";
  const featId = item.feature_id || "UNKNOWN";
  const version = item.version || "UNKNOWN";
  const approval = (
    item.authority?.approval_status ||
    item.approval_status ||
    item.status ||
    "UNKNOWN"
  ).toUpperCase();
  const lifecycle = (
    item.authority?.lifecycle_status ||
    item.lifecycle_status ||
    item.lifecycle ||
    "UNKNOWN"
  ).toUpperCase();

  const validFrom = item.temporal?.valid_from
    ? typeof item.temporal.valid_from === "number"
      ? new Date(item.temporal.valid_from).toISOString().split("T")[0]
      : String(item.temporal.valid_from).split("T")[0]
    : item.valid_from
      ? String(item.valid_from).split("T")[0]
      : "UNKNOWN";

  const validTo = item.temporal?.valid_to
    ? typeof item.temporal.valid_to === "number"
      ? new Date(item.temporal.valid_to).toISOString().split("T")[0]
      : String(item.temporal.valid_to).split("T")[0]
    : item.valid_to
      ? String(item.valid_to).split("T")[0]
      : "PRESENT";

  const sourceDoc = sourceName || "UNKNOWN";
  const section = item.source?.section || item.source_section || item.section || null;
  const page = item.source?.page ?? item.source_page ?? item.page ?? null;

  const supersedesVer =
    item.lineage?.supersedes?.[0] ||
    item.superseded_version ||
    item.supersedes ||
    item.provenance?.resolution?.supersedes_version ||
    null;
  const supersedesReason =
    item.lineage?.superseded_reason ||
    item.superseded_reason ||
    item.provenance?.resolution?.reason ||
    null;
  const rule = item.provenance?.resolution?.rule || item.resolution_rule || null;

  const lines = [
    "========================================================",
    `[AUTHORITATIVE EVIDENCE: ${classification}]`,
    "",
    `Feature: ${featName}`,
    `Feature ID: ${featId}`,
    "",
    `Version: ${version}`,
    `Approval: ${approval}`,
    `Approval Status: ${approval}`,
    `Lifecycle: ${lifecycle}`,
    `Lifecycle Status: ${lifecycle}`,
    "",
    `Effective From: ${validFrom}`,
    `Effective Until: ${validTo}`,
    "",
    `Source: ${sourceDoc}`,
  ];

  if (section) lines.push(`Section: ${section}`);
  if (page != null) lines.push(`Page: ${page}`);
  if (rule) {
    lines.push(`Rule: ${rule}`);
    lines.push(`Precedence Rule: ${rule}`);
  }
  if (supersedesVer) lines.push(`Supersedes: Version ${supersedesVer}`);
  if (supersedesReason) lines.push(`Reason: ${supersedesReason}`);

  lines.push("");
  lines.push("FACTS:");
  lines.push((item.content || item.text || "").trim());
  lines.push("========================================================");

  return lines.join("\n");
}

/**
 * Builds an explicit Unresolved Conflict Banner.
 */
function buildConflictBanner(conflict, resolution = {}) {
  const feat = resolution.feature_id || conflict.feature_id || "System Requirement";
  const cands = conflict.candidates || [];
  const lines = [
    "========================================================",
    `[UNRESOLVED EVIDENCE CONFLICT]`,
    `[UNRESOLVED EVIDENCE CONFLICT: ${feat}]`,
    "",
    `Feature: ${feat}`,
    `CONFLICT TYPE: ${conflict.type || "FACT_CONFLICT"}`,
    `DESCRIPTION: ${
      conflict.description ||
      resolution.resolution_reason ||
      "Two approved records disagree without an authoritative supersession link."
    }`,
    "",
    "Conflicting approved sources:",
  ];

  if (cands.length >= 2) {
    cands.forEach((c) => {
      lines.push(
        `- ${c.source || c.source_doc || "Approved Document"} (v${c.version || "1.0.0"}): ${(c.value || c.content || "").trim()}`
      );
    });
    lines.push("");
    cands.forEach((c, idx) => {
      const label = String.fromCharCode(65 + idx); // A, B, ...
      lines.push(`CANDIDATE ${label}:`);
      lines.push(
        `Source: ${c.source || c.source_doc || "Approved Document"} (Version: ${c.version || "1.0.0"}, Status: ${(c.status || "APPROVED").toUpperCase()})`
      );
      lines.push((c.value || c.content || "").trim());
      lines.push("");
    });
  } else {
    lines.push(
      "- Conflicting approved records present at equal authority tier without supersession."
    );
  }

  lines.push("Instruction:");
  lines.push("INSTRUCTION TO ASSISTANT:");
  lines.push("Do not present either value as an established current fact.");
  lines.push(
    "Conflicting authoritative requirements detected. State both requirements explicitly and inform the user of the contradiction. Do NOT guess which requirement is correct."
  );
  lines.push("========================================================");

  return lines.join("\n");
}

/**
 * Builds an Evolution (DIFF_EVOLUTION) comparison banner.
 */
function buildEvolutionBanner(before, after, options = {}) {
  const feat =
    after?.feature_name ||
    after?.canonical_name ||
    before?.feature_name ||
    after?.feature_id ||
    "Canonical Requirement";
  const reason =
    after?.lineage?.superseded_reason ||
    after?.superseded_reason ||
    after?.provenance?.resolution?.reason ||
    "Requirements evolved across versions";

  const lines = [
    "========================================================",
    `[EVOLUTION EVIDENCE]`,
    `[EVOLUTION EVIDENCE: ${feat}]`,
    "",
    "BEFORE:",
    `Version ${before.version || "1.0.0"} (Status: ${(before.authority?.lifecycle_status || before.lifecycle || "SUPERSEDED").toUpperCase()})`,
    `Source: ${before.source?.document_name || before.source_doc || "Baseline Document"}`,
    (before.content || before.text || "").trim(),
  ];

  const intermediates = Array.isArray(options.intermediates) ? options.intermediates : [];
  for (const mid of intermediates) {
    lines.push("");
    lines.push("INTERMEDIATE:");
    lines.push(
      `Version ${mid.version || "1.1.0"} (Status: ${(mid.authority?.lifecycle_status || mid.lifecycle || "SUPERSEDED").toUpperCase()})`
    );
    lines.push(`Source: ${mid.source?.document_name || mid.source_doc || "Intermediate Document"}`);
    lines.push((mid.content || mid.text || "").trim());
  }

  lines.push("");
  lines.push("AFTER:");
  lines.push(
    `Version ${after.version || "2.0.0"} (Status: ${(after.authority?.lifecycle_status || after.lifecycle || "ACTIVE").toUpperCase()})`
  );
  lines.push(`Source: ${after.source?.document_name || after.source_doc || "Successor Document"}`);
  lines.push((after.content || after.text || "").trim());
  lines.push("");
  lines.push("CHANGE:");
  lines.push(reason);
  lines.push("========================================================");

  return lines.join("\n");
}

/**
 * Builds a Historical point-in-time banner.
 */
function buildHistoricalBanner(item, asOf) {
  const feat =
    item.feature_name || item.canonical_name || item.feature_id || "Canonical Requirement";
  const validFrom = item.temporal?.valid_from
    ? typeof item.temporal.valid_from === "number"
      ? new Date(item.temporal.valid_from).toISOString().split("T")[0]
      : String(item.temporal.valid_from).split("T")[0]
    : item.valid_from
      ? String(item.valid_from).split("T")[0]
      : "UNKNOWN";

  const validTo = item.temporal?.valid_to
    ? typeof item.temporal.valid_to === "number"
      ? new Date(item.temporal.valid_to).toISOString().split("T")[0]
      : String(item.temporal.valid_to).split("T")[0]
    : item.valid_to
      ? String(item.valid_to).split("T")[0]
      : "PRESENT";

  const asOfStr = asOf
    ? typeof asOf === "number"
      ? new Date(asOf).toISOString().split("T")[0]
      : String(asOf).split("T")[0]
    : "SPECIFIED HISTORICAL POINT";

  const lines = [
    "========================================================",
    `[HISTORICAL EVIDENCE]`,
    `[HISTORICAL EVIDENCE: ${feat}]`,
    "",
    `Target Date: ${asOfStr}`,
    `Resolved Version: ${item.version || "1.0.0"}`,
    `Status: HISTORICAL`,
    `Effective From: ${validFrom}`,
    `Effective Until: ${validTo}`,
    `Source: ${item.source?.document_name || item.source_doc || "Historical Specification"}`,
    "",
    "FACTS:",
    (item.content || item.text || "").trim(),
    "========================================================",
  ];

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 2. Contradiction Detection & Context Integrity Evaluation Layer
// ---------------------------------------------------------------------------

/**
 * Evaluates the integrity of the assembled evidence context.
 * Deterministically checks for contradictions, stale versions, missing provenance,
 * invalid temporal selection, or incomplete diff pairs.
 *
 * @param {Object} params
 * @returns {Object} Evaluation report
 */
function evaluateContextIntegrity({
  evidence = [],
  intent = "CURRENT_STATE",
  asOf = null,
  resolution = null,
  budget = 8000,
} = {}) {
  const issues = [];
  const items = Array.isArray(evidence) ? evidence : [];
  const now = Date.now();

  let authoritativeCount = 0;
  let supportingCount = 0;
  let historicalCount = 0;
  let supersededCount = 0;
  let missingProvCount = 0;
  let duplicateCount = 0;

  // Track seen hashes / keys for deduplication check
  const seenKeys = new Set();

  // 1. Unresolved Conflict from Resolver
  if (resolution && resolution.status === RESOLUTION_STATES.CONFLICT_UNRESOLVED) {
    const conflict = resolution.conflicts?.[0] || {};
    issues.push({
      type: CONTEXT_ISSUE_TYPES.UNRESOLVED_CONFLICT,
      severity: SEVERITY.CRITICAL,
      feature_id: resolution.feature_id || conflict.feature_id || null,
      description: resolution.resolution_reason || "Unresolved conflict at highest authority tier.",
      resolution_status: "UNRESOLVED",
    });
  }

  // 2. Scan Candidate Items
  for (const item of items) {
    const sourceName =
      item.source?.document_name || item.source_doc || item.source_name || item.file;
    const featId = item.feature_id;
    const lifecycle = (item.authority?.lifecycle_status || item.lifecycle || "").toLowerCase();
    const isSuperseded =
      lifecycle === "superseded" ||
      item.lineage?.superseded_by != null ||
      item.superseded_by != null;
    const isHistorical = lifecycle === "superseded" || item.role === "HISTORICAL";

    // Provenance completeness check
    if (!sourceName || !featId) {
      missingProvCount++;
      issues.push({
        type: CONTEXT_ISSUE_TYPES.MISSING_PROVENANCE,
        severity: !sourceName && !featId ? SEVERITY.CRITICAL : SEVERITY.WARNING,
        feature_id: featId || "UNKNOWN",
        description:
          `Missing critical provenance metadata: ${!sourceName ? "source_document" : ""} ${!featId ? "feature_id" : ""}`.trim(),
        resolution_status: "RESOLVED_WITH_WARNING",
      });
    }

    // Missing temporal boundaries check
    const hasTemporalFrom = item.temporal?.valid_from != null || item.valid_from != null;
    if (!hasTemporalFrom) {
      issues.push({
        type: CONTEXT_ISSUE_TYPES.MISSING_TEMPORAL_BOUNDARIES,
        severity: SEVERITY.WARNING,
        feature_id: featId || "UNKNOWN",
        description: "Candidate chunk lacks valid_from boundary.",
        resolution_status: "RESOLVED_WITH_WARNING",
      });
    }

    // Duplicate check
    const hashKey = item.content_hash || (item.content ? item.content.trim() : item.id);
    if (hashKey) {
      if (seenKeys.has(hashKey)) {
        duplicateCount++;
        issues.push({
          type: CONTEXT_ISSUE_TYPES.DUPLICATE_EVIDENCE,
          severity: SEVERITY.WARNING,
          feature_id: featId || "UNKNOWN",
          description: "Duplicate evidence chunk detected in context.",
          resolution_status: "RESOLVED",
        });
      } else {
        seenKeys.add(hashKey);
      }
    }

    // Role counting
    if (item.role === "SUPPORTING") {
      supportingCount++;
    } else if (isHistorical || item.role === "HISTORICAL") {
      historicalCount++;
    } else {
      authoritativeCount++;
    }

    if (isSuperseded) {
      supersededCount++;
    }

    // 3. Stale Evidence Check for CURRENT_STATE
    if (intent === "CURRENT_STATE" && item.role !== "SUPPORTING") {
      if (isSuperseded) {
        issues.push({
          type: CONTEXT_ISSUE_TYPES.STALE_EVIDENCE,
          severity: SEVERITY.CRITICAL,
          feature_id: featId,
          version: item.version,
          description: `Superseded version ${item.version} included in CURRENT_STATE context.`,
          resolution_status: "UNRESOLVED",
        });
      }
      // Expired validity interval check
      const validToMs = item.temporal?.valid_to
        ? typeof item.temporal.valid_to === "number"
          ? item.temporal.valid_to
          : Date.parse(item.temporal.valid_to)
        : null;
      if (validToMs && validToMs <= now) {
        issues.push({
          type: CONTEXT_ISSUE_TYPES.STALE_EVIDENCE,
          severity: SEVERITY.CRITICAL,
          feature_id: featId,
          version: item.version,
          description: `Expired record (valid_to: ${new Date(validToMs).toISOString().split("T")[0]}) included in CURRENT_STATE.`,
          resolution_status: "UNRESOLVED",
        });
      }
    }
  }

  // 4. Incomplete Evolution Pair Check
  if (intent === "DIFF_EVOLUTION" && resolution) {
    const evo = resolution.evolution || [];
    const hasBefore = evo.some((e) => e.role === "BEFORE");
    const hasAfter = evo.some((e) => e.role === "AFTER");
    if (evo.length > 0 && (!hasBefore || !hasAfter)) {
      issues.push({
        type: CONTEXT_ISSUE_TYPES.INCOMPLETE_EVOLUTION_PAIR,
        severity: SEVERITY.CRITICAL,
        feature_id: resolution.feature_id,
        description:
          "Evolution context is missing either predecessor (BEFORE) or successor (AFTER) version.",
        resolution_status: "UNRESOLVED",
      });
    }
  }

  // 5. Requirements vs Implementation Coexistence Detection
  const hasReq = items.some(
    (i) =>
      i.evidence_type === "REQUIREMENT" ||
      /requirement|spec/i.test(i.source?.document_name || i.source_doc || "")
  );
  const hasImpl = items.some(
    (i) =>
      i.role === "IMPLEMENTATION" ||
      i.evidence_type === "IMPLEMENTATION" ||
      /implement|deploy|status/i.test(i.source?.document_name || i.source_doc || "")
  );
  if (hasReq && hasImpl) {
    issues.push({
      type: CONTEXT_ISSUE_TYPES.REQUIREMENT_VS_IMPLEMENTATION,
      severity: SEVERITY.INFO,
      feature_id: resolution?.feature_id || items[0]?.feature_id || null,
      description:
        "Both authoritative requirements and as-built implementation records present in context.",
      resolution_status: "RESOLVED",
    });
  }

  // Determine Overall Status
  const criticalCount = issues.filter((i) => i.severity === SEVERITY.CRITICAL).length;
  const warningCount = issues.filter((i) => i.severity === SEVERITY.WARNING).length;

  let status = EVALUATION_STATUS.PASS;
  if (criticalCount > 0) {
    status = EVALUATION_STATUS.FAIL;
  } else if (warningCount > 0) {
    status = EVALUATION_STATUS.WARNING;
  }

  // Calculate Metrics
  const total = items.length;
  const metrics = {
    provenance_completeness:
      total > 0 ? Number(((total - missingProvCount) / total).toFixed(3)) : 1.0,
    temporal_selection_accuracy:
      total > 0
        ? Number(((total - (intent === "CURRENT_STATE" ? supersededCount : 0)) / total).toFixed(3))
        : 1.0,
    superseded_leakage_rate:
      total > 0 && intent === "CURRENT_STATE" ? Number((supersededCount / total).toFixed(3)) : 0.0,
    duplicate_evidence_rate: total > 0 ? Number((duplicateCount / total).toFixed(3)) : 0.0,
  };

  return {
    status,
    intent,
    evidence_count: total,
    authoritative_count: authoritativeCount,
    supporting_count: supportingCount,
    historical_count: historicalCount,
    superseded_count: supersededCount,
    conflict_count: criticalCount,
    missing_provenance_count: missingProvCount,
    issues,
    metrics,
  };
}

// ---------------------------------------------------------------------------
// 3. Temporal Context Assembler (`assembleTemporalContext`)
// ---------------------------------------------------------------------------

/**
 * Assembles a complete, structured, temporal context pack.
 * Respects token budgets, treats evidence as atomic units, and performs evaluation.
 *
 * @param {Object} params
 * @returns {Object} { text, evaluation, resolution, metrics }
 */
function assembleTemporalContext({
  resolution = null,
  candidates = [],
  query = "",
  intent = "CURRENT_STATE",
  asOf = null,
  version = null,
  budget = 8000,
  options = {},
} = {}) {
  // If resolution is not pre-computed, compute it via EPR
  let res = resolution;
  if (!res && Array.isArray(candidates) && candidates.length > 0) {
    res = resolveEvidence(candidates, { query, intent, asOf, version });
  }

  const effectiveIntent = res?.intent || intent || "CURRENT_STATE";
  const sections = [];

  // Header: Query Intent
  sections.push(`[QUERY INTENT: ${effectiveIntent}]`);
  sections.push(ASSISTANT_DIRECTIVES);

  // 1. Conflict Unresolved Case
  if (res && res.status === RESOLUTION_STATES.CONFLICT_UNRESOLVED) {
    const conflict = res.conflicts?.[0] || {};
    const conflictBlock = buildConflictBanner(conflict, res);
    sections.push(conflictBlock);

    const evalReport = evaluateContextIntegrity({
      evidence: conflict.candidates || [],
      intent: effectiveIntent,
      resolution: res,
      budget,
    });

    sections.push(
      `[CONTEXT EVALUATION SUMMARY: ${evalReport.status}]\nStatus: ${evalReport.status} | Conflicts: ${evalReport.conflict_count} | Canonical claim prohibited.`
    );

    return {
      text: sections.join("\n\n"),
      evaluation: evalReport,
      resolution: res,
      metrics: evalReport.metrics,
    };
  }

  // 2. Evolution Case (DIFF_EVOLUTION)
  if (effectiveIntent === "DIFF_EVOLUTION" && res?.evolution?.length) {
    const before = res.evolution.find((e) => e.role === "BEFORE") || res.evolution[0];
    const after =
      res.evolution.find((e) => e.role === "AFTER") || res.evolution[res.evolution.length - 1];
    const intermediates = res.evolution.filter((e) => e.role === "INTERMEDIATE");

    if (before && after && before !== after) {
      const evoBlock = buildEvolutionBanner(before, after, { intermediates });
      // Atomic pair check against budget
      if (evoBlock.length > budget) {
        sections.push(
          `[DIFF INCOMPLETE: Insufficient budget to include both predecessor and successor versions. Neither was truncated partially.]`
        );
      } else {
        sections.push(evoBlock);
      }
    } else if (before) {
      sections.push(
        `[EVOLUTION EVIDENCE: INITIAL BASELINE]\nVersion ${before.version || "1.0.0"} (Status: ${(before.authority?.lifecycle_status || "ACTIVE").toUpperCase()})\nSource: ${before.source?.document_name || "Baseline"}\n\n${before.content}`
      );
    }

    const evalReport = evaluateContextIntegrity({
      evidence: res.evolution,
      intent: effectiveIntent,
      resolution: res,
      budget,
    });

    sections.push(
      `[CONTEXT EVALUATION SUMMARY: ${evalReport.status}]\nStatus: ${evalReport.status} | Issues: ${evalReport.issues.length}`
    );

    return {
      text: sections.join("\n\n"),
      evaluation: evalReport,
      resolution: res,
      metrics: evalReport.metrics,
    };
  }

  // 3. Historical Case (HISTORICAL_STATE)
  if (effectiveIntent === "HISTORICAL_STATE") {
    const histItems = res?.selected?.length
      ? res.selected
      : res?.historical?.length
        ? res.historical
        : [];
    if (!histItems.length) {
      const asOfStr = asOf
        ? typeof asOf === "number"
          ? new Date(asOf).toISOString().split("T")[0]
          : String(asOf).split("T")[0]
        : "the requested date";
      sections.push(
        `[HISTORICAL EVIDENCE UNAVAILABLE]\nNo authoritative historical records cover ${asOfStr}.\nCurrent active versions were NOT substituted.`
      );
    } else {
      for (const item of histItems) {
        sections.push(buildHistoricalBanner(item, asOf));
      }
    }

    const evalReport = evaluateContextIntegrity({
      evidence: histItems,
      intent: effectiveIntent,
      asOf,
      resolution: res,
      budget,
    });

    sections.push(
      `[CONTEXT EVALUATION SUMMARY: ${evalReport.status}]\nStatus: ${evalReport.status} | Historical Records: ${histItems.length}`
    );

    return {
      text: sections.join("\n\n"),
      evaluation: evalReport,
      resolution: res,
      metrics: evalReport.metrics,
    };
  }

  // 4. Current State (CURRENT_STATE) & General Case
  const selectedItems = res?.selected || [];
  const supportingItems = res?.supporting || [];
  const assembledItems = [];

  let hasRequirement = false;
  let hasImplementation = false;

  for (const item of selectedItems) {
    // Strictly exclude superseded and deprecated items from current factual claims
    const lifecycle = (item.authority?.lifecycle_status || item.lifecycle || "").toLowerCase();
    if (lifecycle === "superseded" || item.lineage?.superseded_by != null) {
      continue;
    }
    if (lifecycle === "deprecated") {
      continue;
    }

    if (
      item.role === "IMPLEMENTATION" ||
      item.evidence_type === "IMPLEMENTATION" ||
      /implement|deploy|status/i.test(item.source?.document_name || item.source_doc || "")
    ) {
      hasImplementation = true;
    } else {
      hasRequirement = true;
    }

    assembledItems.push(item);
  }

  // Requirement vs Implementation Notice
  if (hasRequirement && hasImplementation) {
    sections.push(REQUIREMENT_VS_IMPLEMENTATION_NOTICE);
  }

  // Allocate budget to Authoritative blocks FIRST (never drop authoritative for supporting),
  // then emit in Recency-Anchored Order: Supporting first, Authoritative LAST (closest to question).
  let usedChars = sections.join("\n\n").length;
  const authoritativeBlocks = [];
  for (const item of assembledItems) {
    const bannerBlock = buildEvidenceBanner(item);
    if (usedChars + bannerBlock.length <= budget || authoritativeBlocks.length === 0) {
      authoritativeBlocks.push(bannerBlock);
      usedChars += bannerBlock.length;
    }
  }

  const supportingBlocks = [];
  for (const sup of supportingItems) {
    const supBlock = `[SUPPORTING EVIDENCE]\nFile: ${sup.source?.document_name || sup.source_doc || "Project File"}${sup.source?.section ? ` · ${sup.source.section}` : ""}\n\n${(sup.content || sup.text || "").trim()}`;
    if (usedChars + supBlock.length <= budget) {
      supportingBlocks.push(supBlock);
      usedChars += supBlock.length;
    }
  }

  for (const supBlock of supportingBlocks) {
    sections.push(supBlock);
  }
  if (supportingBlocks.length > 0 && authoritativeBlocks.length > 0) {
    sections.push(
      "[PRECEDENCE RULE]\nThe [AUTHORITATIVE EVIDENCE] below is the current approved truth and overrides any older or conflicting supporting notes above."
    );
  }
  for (const authBlock of authoritativeBlocks) {
    sections.push(authBlock);
  }

  const evalReport = evaluateContextIntegrity({
    evidence: [...assembledItems, ...supportingItems],
    intent: effectiveIntent,
    resolution: res,
    budget,
  });

  sections.push(
    `[CONTEXT EVALUATION SUMMARY: ${evalReport.status}]\nStatus: ${evalReport.status} | Authoritative: ${assembledItems.length} | Supporting: ${supportingItems.length}`
  );

  return {
    text: sections.join("\n\n"),
    evaluation: evalReport,
    resolution: res,
    metrics: evalReport.metrics,
  };
}

/**
 * Enhanced formatEvidenceForContext utilizing Phase 7 assembly engine.
 * Fully backward-compatible with Phase 6 callers.
 */
function formatEvidenceForContext(resolution, budget = 8000) {
  if (!resolution) return "";
  const assembled = assembleTemporalContext({ resolution, budget });
  return assembled.text || "";
}

// ---------------------------------------------------------------------------
// 4. Main Answer Messages Builder (`buildAnswerMessages`)
// ---------------------------------------------------------------------------

/**
 * Builds the complete prompt message array for the answer model.
 */
function buildAnswerMessages({
  deliverable,
  web = false,
  typed = false,
  proactive = true,
  deep = false,
  meeting = {},
  summary = "",
  transcript = [],
  now = Date.now(),
  contextSeconds = 120,
  thread = [],
  focus,
  instructions = "", // the USER's own standing instructions for this copilot
  plan = "", // what the USER wrote about this meeting (agenda, to-dos, goals)
  reference = "", // project files that are not indexed (small ones, inlined)
  attachment = null, // { name, content }: the document the USER attached to this typed question
  behavior = "", // learned guide on how the copilot should behave (global)
  userNames = "", // what the others call the USER
  speakerRoles = null, // { "OTHER-2": "client", ... } the USER marked in the transcript tab
  catalog = "", // one line per indexed project file or Tier 0 static prefix
  repoCard = "", // connected repo's Tier 0 router card; has its own budget so the doc catalog cannot cut it
  catalogVolatile = "", // volatile git/dirty state kept after static prefix for KV cache reuse
  screen = "", // what the USER's screen shows right now (a vision note, already worded with its age)
  screenImage = false, // a screenshot rides along with this message
  passages = "", // the matching pieces of those files for this moment, already worded
  meetingMemory = "", // the last meetings' decisions, commitments and matching excerpts; only for a question about earlier meetings
  workspace = "", // PGAGI Workspace tickets and chat read for this question (a block that carries its own header)
  caveat = "", // one line after the question, e.g. when the files only partly cover it
  ledger = "", // the live notes list (open asks, conflicts, commitments, decisions), for a Help card
  evidenceResolution = null, // Phase 6 & 7: structured Evidence Precedence Resolver result
  temporalContext = null, // Phase 7: optional direct temporal context assembly
  budget = ANSWER_BUDGET,
}) {
  // Most stable first, so a provider's prompt cache keeps the card prefix when only the lighter blocks change:
  // doc catalog and repo card (change when files or the repo do), then the user's instructions and the learned behaviour
  // guide (change when the user edits them or gives feedback), then this meeting, then what differs on every turn.
  const parts = [];
  if (catalog) parts.push(tag("catalog", clipText(catalog, budget.catalog)));
  if (repoCard) parts.push(tag("repo_card", clipText(repoCard, budget.repoCard)));
  if (instructions)
    parts.push(
      tag(
        "instructions",
        `The USER's standing instructions (follow them unless they conflict with the reply format):\n${clipText(instructions, budget.instructions)}`
      )
    );
  if (behavior)
    parts.push(
      tag(
        "behavior",
        `How the USER wants this copilot to behave (learned from their feedback; applies to every project and meeting):\n${clipText(behavior, budget.behavior)}`
      )
    );
  const roleLine = (role) =>
    Object.entries(speakerRoles ?? {})
      .filter(([, r]) => r === role)
      .map(([l]) => l)
      .join(", ");
  const clientIs = roleLine("client");
  const teamIs = roleLine("team");
  if (clientIs || teamIs)
    parts.push(
      tag(
        "speakers",
        `Who is who: ${clientIs ? `${clientIs} = the client's side. ` : ""}${teamIs ? `${teamIs} = the USER's own team. ` : ""}USER is always the USER's own team. Use this to read whose view or request a line is, and what the USER's side should say back.`
      )
    );
  if (userNames) parts.push(`The USER is called ${userNames} (speech-to-text often misspells it).`);
  // A live answer about dates needs today's ("nine weeks from now").
  if (deliverable === "reply" || deliverable === "help")
    parts.push(
      `Today is ${new Date(now).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}.${weeksAhead(now, focus)}`
    );
  if (meeting.title)
    parts.push(tag("meeting", `Meeting: ${clip(oneLine(meeting.title), budget.meeting)}`));
  if (plan)
    parts.push(
      tag(
        "plan",
        `The USER's notes for this meeting (agenda, to-dos, goals):\n${clipText(plan, budget.plan)}`
      )
    );
  if (reference)
    parts.push(
      tag(
        "reference",
        `Reference files the USER attached (use when relevant, name the file when you rely on it):\n${clipText(reference, budget.reference)}`
      )
    );
  if (catalogVolatile)
    parts.push(tag("repo_state", clipText(catalogVolatile, budget.catalogVolatile)));
  if (screen || screenImage)
    parts.push(
      tag(
        "screen",
        `What the USER is looking at on their own screen (the others in the call may be sharing it or not). ${
          screenImage ? "The attached image is a screenshot of it. " : ""
        }Ground the answer in it when it bears on the moment: name the screen, element or text you mean, and say what to look at, ask or do there. It can be seconds old, so never claim to see anything beyond it, and ignore it when it has nothing to do with the talk.${
          screen ? `\n${clipText(screen, budget.screen ?? 900)}` : ""
        }`
      )
    );

  let effectivePassages = passages;
  if (temporalContext && typeof temporalContext.text === "string") {
    effectivePassages = temporalContext.text;
  } else if (evidenceResolution) {
    if (typeof evidenceResolution.formatForContext === "function") {
      effectivePassages = evidenceResolution.formatForContext(budget.passages);
    } else {
      const assembled = assembleTemporalContext({
        resolution: evidenceResolution,
        budget: budget.passages,
      });
      if (assembled && assembled.text) {
        effectivePassages = assembled.text;
      }
    }
  }

  const numbered = numberPassages(effectivePassages);
  if (numbered.text) parts.push(tag("passages", clipText(numbered.text, budget.passages)));

  if (meetingMemory)
    parts.push(tag("past_meetings", clipText(meetingMemory, budget.meetingMemory)));

  if (workspace) parts.push(tag("pgagi_workspace", clipText(workspace, budget.workspace ?? 6000)));

  if (summary)
    parts.push(
      tag(
        "summary",
        `Summary of the meeting so far:\n${clipText(oneLine(summary), budget.summary)}`
      )
    );
  const lines = transcriptLines(transcript, { now, contextSeconds }, budget.transcript);
  if (lines.length)
    parts.push(tag("transcript", `Recent transcript, oldest first:\n${lines.join("\n")}`));
  const cards = newest(
    thread.map((c) => {
      const answer = `${c.title ? c.title + ": " : ""}${clipText(oneLine(c.body ?? c.gist ?? ""), 300)}`;
      // The question is kept so a follow-up ("how does it handle caching?") can be read against what was asked.
      return c.question
        ? `- Q: ${clipText(oneLine(c.question), 160)}\n  A: ${answer}`
        : `- ${answer}`;
    }),
    budget.thread
  );
  if (cards.length)
    parts.push(
      tag("thread", `Earlier cards in this thread (do not repeat them):\n${cards.join("\n")}`)
    );
  if (ledger)
    parts.push(
      tag(
        "open_notes",
        `Open notes kept so far (use one only when it is about the same subject as 'Help with'; never add a line about another topic, and never invent a note):\n${clipText(ledger, budget.ledger ?? 1400)}`
      )
    );
  if (attachment?.content) {
    const cut = attachment.content.length > budget.attachment;
    parts.push(
      tag(
        "attached_document",
        `${attachment.name} (the USER attached it to this question${cut ? "; only its beginning fits here, so say so if the answer may be further on" : ""}):\n${attachment.content.slice(0, budget.attachment)}`
      )
    );
  }
  parts.push(
    tag(
      "question",
      `${proactive || deliverable === "help" ? "Help with" : "The USER asks"}:\n${clip(oneLine(focus), budget.focus)}`
    )
  );
  if (caveat) parts.push(caveat);

  // Last line wins: the model skips the search tool unless told right where it answers.
  // Not for Help: it is nearly always about the USER's own work, and a forced search adds seconds while they wait
  // (a Help card about "did you add a delay to the card animation?" searched the web). Help may still search
  // when the system prompt's rule says the question needs an outside fact.
  // Not for a typed question either: it is often about the USER's own files, and the system prompt says when to search.
  if (web && !typed && (deep || deliverable !== "help"))
    parts.push("Run a web search for this before you answer.");
  if (proactive)
    parts.push(
      deliverable === "check"
        ? STATEMENT_CHECK
        : deliverable === "reply"
          ? "Reply now, starting with FACTS:."
          : PROACTIVE_CHECK
    );

  return [
    {
      role: "system",
      content: buildSystemPrompt({
        deliverable,
        web,
        typed,
        proactive,
        deep,
        cited: numbered.count > 0,
        needDeep: numbered.count > 0 || Boolean(repoCard),
      }),
    },
    { role: "user", content: parts.join("\n\n") },
  ];
}

// ---------------------------------------------------------------------------
// Module Exports
// ---------------------------------------------------------------------------

module.exports = {
  buildAnswerMessages,
  assembleTemporalContext,
  buildEvidenceBanner,
  buildConflictBanner,
  buildEvolutionBanner,
  buildHistoricalBanner,
  evaluateContextIntegrity,
  formatEvidenceForContext,
  CONTEXT_ISSUE_TYPES,
  EVALUATION_STATUS,
  SEVERITY,
  REQUIREMENT_VS_IMPLEMENTATION_NOTICE,
  ASSISTANT_DIRECTIVES,
};
