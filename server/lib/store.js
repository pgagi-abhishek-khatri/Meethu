// One small private file per person in Vercel Blob: their OpenRouter key.
const at = (email) => `openrouter/${email}.txt`;

async function read(email) {
  const { get } = require("@vercel/blob");
  const file = await get(at(email), { access: "private" });
  return file ? new Response(file.stream).text() : null;
}

// Fails if the file exists, so two sign-ins at once end up with one key.
async function write(email, value) {
  const { put } = require("@vercel/blob");
  await put(at(email), value, { access: "private" });
}

module.exports = { read, write };
