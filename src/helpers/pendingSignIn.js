// A sign-in token is taken only after this app started a sign-in, once: any web page can open a
// meethu:// link carrying someone else's token.
// ponytail: a pending flag, not a `state` check, because the sign-in website does not echo one back.
// Kept in memory, so quitting mid sign-in means signing in again.
const WINDOW_MS = 10 * 60 * 1000;
let startedAt = null;

function start(now = Date.now()) {
  startedAt = now;
}

function consume(now = Date.now()) {
  const pending = startedAt !== null && now - startedAt <= WINDOW_MS;
  startedAt = null;
  return pending;
}

module.exports = { start, consume };
