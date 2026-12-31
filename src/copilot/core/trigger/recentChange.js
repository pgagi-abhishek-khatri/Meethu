// Helpers over the recent-change patterns (kept apart from intentPatterns.js, which exports pattern lists only).
const { RECENT_CHANGE_PATTERNS } = require("./intentPatterns");

const PR_CUE = /\b(?:prs?|pull\s+requests?)\b/i;
const isRecentChangeQuery = (q) => RECENT_CHANGE_PATTERNS.some((re) => re.test(String(q ?? "")));

module.exports = { PR_CUE, isRecentChangeQuery };
