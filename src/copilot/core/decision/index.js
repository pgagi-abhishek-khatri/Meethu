const { DEFAULT_DECISION_CONFIG, getDecisionEnv } = require("./config");
const { buildDecisionState } = require("./buildState");
const { buildQuestions, KINDS } = require("./questions");
const { interpret, fallbackDecision } = require("./interpret");
const { createLiquidClient } = require("./liquidClient");
const { decide, checkProjectNeed, DEFAULT_SETTINGS } = require("./decide");
const screen = require("./screenshotCheck");

module.exports = {
  DEFAULT_DECISION_CONFIG,
  DEFAULT_SETTINGS,
  getDecisionEnv,
  buildDecisionState,
  buildQuestions,
  KINDS,
  interpret,
  fallbackDecision,
  createLiquidClient,
  decide,
  checkProjectNeed,
  buildLookCheck: screen.buildLookCheck,
  interpretLookCheck: screen.interpretLookCheck,
  buildScreenJudge: screen.buildScreenJudge,
  interpretScreenJudge: screen.interpretScreenJudge,
};
