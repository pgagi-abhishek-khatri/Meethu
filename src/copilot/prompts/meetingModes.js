// Meeting types: each has a guide that rides in every answer prompt (see contextPack `meeting_type`).
// The data lives in config/meetingModes.json so the window can list the same types.
const { default: DEFAULT_MODE, modes: MODES } = require("../config/meetingModes.json");

const byId = new Map(MODES.map((m) => [m.id, m]));
const isMode = (id) => byId.has(id);
// "general" is the plain default: it adds a light guide too, but a missing or unknown id adds nothing.
const modeGuide = (id) => byId.get(id)?.guide ?? "";

module.exports = { MODES, DEFAULT_MODE, isMode, modeGuide };
