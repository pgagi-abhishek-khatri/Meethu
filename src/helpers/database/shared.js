// Text a local writer creates is the user's: recording it as a set lets
// conflict Keep tell it from text this device merely pulled. A blank stays
// unmarked, as it never clears anything.
function typedTextOperation(text) {
  return typeof text === "string" && text.trim() ? "set" : null;
}

function rowMatchesSnapshot(row, snapshot, fields) {
  return fields.every((field) => {
    const fallback = field.endsWith("_edit_generation") ? 0 : null;
    const expected = snapshot[field] === undefined ? fallback : snapshot[field];
    return row[field] === expected;
  });
}

module.exports = {
  typedTextOperation,
  rowMatchesSnapshot,
};
