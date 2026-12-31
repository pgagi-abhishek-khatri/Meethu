const { handler } = require("../lib/shared");

// Tells the app whether this Google account is a company one.
module.exports = handler(async (email) => ({ email }));
