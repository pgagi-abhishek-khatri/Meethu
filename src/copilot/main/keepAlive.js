// Node's fetch closes an idle connection after 4 s, so in a meeting nearly every call opened a new one: 210 to 240 ms to
// the first byte instead of 80 to 110 (measured to OpenRouter, 2026-12-26). Kept for two minutes instead.
// ponytail: Node has no public setting for this without adding undici as a dependency; the built-in Agent is taken from the
// slot undici itself uses. When it is not there, or somebody set another dispatcher, nothing changes.
const SLOT = Symbol.for("undici.globalDispatcher.1");

async function keepConnections(ms = 120_000) {
  try {
    await fetch("data:,"); // creates the default dispatcher, no network
    const current = globalThis[SLOT];
    if (current?.constructor?.name !== "Agent" || current.keptByCopilot) return false;
    const agent = new current.constructor({ keepAliveTimeout: ms });
    agent.keptByCopilot = true;
    globalThis[SLOT] = agent;
    return true;
  } catch {
    return false;
  }
}

module.exports = { keepConnections };
