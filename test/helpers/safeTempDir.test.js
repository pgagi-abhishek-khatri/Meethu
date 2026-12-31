const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { getPrivateTempDir } = require("../../src/helpers/safeTempDir");

test(
  "meeting audio goes to a folder only this user can open",
  { skip: process.platform === "win32" },
  () => {
    const dir = getPrivateTempDir();
    assert.equal(path.basename(dir), "meeting-audio");
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  }
);
