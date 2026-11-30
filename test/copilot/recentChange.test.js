const test = require("node:test");
const assert = require("node:assert/strict");
const { isRecentChangeQuery } = require("../../src/copilot/core/trigger/recentChange");

test("recent-change questions are recognised however they are phrased", () => {
  for (const q of [
    "what changed recently",
    "what are the latest changes that has happened in the project, in the recent days",
    "The recent policy changes that we have made in the project",
    "what happened in the project in the recent days",
    "anything new this week",
    "show me the last 5 commits",
  ])
    assert.equal(isRecentChangeQuery(q), true, q);
  for (const q of ["how does the router work", "explain the OKF registry", "what is our pricing"])
    assert.equal(isRecentChangeQuery(q), false, q);
});
