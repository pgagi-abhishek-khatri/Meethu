// "Delete everything": every file the copilot keeps in the app's data folder (meetings, uploaded project files, code
// summaries, settings, keys) and the PGAGI Workspace login. By prefix, so a file added later is covered too.
const fs = require("fs");
const path = require("path");

const isCopilotData = (name) => /^copilot[.-]/.test(name) || /^pgagi-login\b/.test(name);

// Returns what could not be deleted, one line each. Close the copilot first: Windows refuses to delete an open file.
function eraseCopilotData(dir) {
  const errors = [];
  for (const name of fs.readdirSync(dir).filter(isCopilotData)) {
    try {
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    } catch (error) {
      errors.push(`${name}: ${error.message}`);
    }
  }
  return errors;
}

module.exports = { eraseCopilotData };
