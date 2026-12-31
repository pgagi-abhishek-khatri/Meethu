// Keeps a meeting's speech connection alive: notices a dead socket, and retries a lost one for about ten
// minutes before giving up. Pure of Electron; ipc/meetingTranscription.js supplies the actual reconnect.

const RETRY_DELAYS_MS = [0, 1000, 2000, 4000, 8000, 15000];
// Counted in tries, not clock time, so a laptop that slept through the outage still gets its full share.
const MAX_TRIES = 45;
// A connection that held this long starts the next outage with fresh tries.
const STABLE_AFTER_MS = 60 * 1000;
const HEARTBEAT_MS = 10 * 1000;
// After a wake, a live socket answers a ping well within this.
const WAKE_CHECK_MS = 5 * 1000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `attempt()` resolves to "connected", "retry" or "fatal". `run(isCurrent)` resolves to "connected", "failed" or
 * "cancelled" (the meeting ended meanwhile); calls made during a run join it.
 */
function createConnectionRecovery({ attempt, onState = () => {}, sleep = wait, now = Date.now }) {
  let running = null;
  let tries = 0;
  let connectedAt = 0;

  const loop = async (isCurrent) => {
    if (now() - connectedAt > STABLE_AFTER_MS) tries = 0;
    onState("reconnecting");
    while (tries < MAX_TRIES) {
      await sleep(RETRY_DELAYS_MS[Math.min(tries, RETRY_DELAYS_MS.length - 1)]);
      if (!isCurrent()) return "cancelled";
      tries++;
      const result = await attempt(tries);
      if (!isCurrent()) return "cancelled";
      if (result === "connected") {
        connectedAt = now();
        onState("connected");
        return "connected";
      }
      if (result === "fatal") return "failed";
    }
    return "failed";
  };

  return {
    get active() {
      return running !== null;
    },
    run(isCurrent = () => true) {
      running ??= loop(isCurrent).finally(() => {
        running = null;
      });
      return running;
    },
  };
}

/**
 * Pings `streaming.ws` and ends it when a whole interval passes without any sign of life, which makes the client
 * report a lost connection. Keeps `streaming.lastAliveAt`: audio sent after it may never have arrived.
 */
function startHeartbeat(streaming, { intervalMs = HEARTBEAT_MS, now = Date.now } = {}) {
  const ws = streaming.ws;
  if (!ws?.ping) return;
  let dead = false;
  let heard = true;
  const alive = () => {
    if (dead) return;
    heard = true;
    streaming.lastAliveAt = now();
  };
  alive();
  const timer = setInterval(() => {
    if (!heard) {
      dead = true;
      ws.terminate();
      return;
    }
    heard = false;
    try {
      ws.ping();
    } catch {
      // closing already; its close event does the rest
    }
  }, intervalMs);
  timer.unref?.();
  // Sleep usually kills the socket without telling anyone: ask now instead of waiting out two intervals.
  streaming.checkAlive = () => {
    if (dead) return;
    heard = false;
    try {
      ws.ping();
    } catch {}
    setTimeout(() => {
      if (heard || dead) return;
      dead = true;
      ws.terminate();
    }, WAKE_CHECK_MS).unref?.();
  };
  ws.on("message", alive);
  ws.on("pong", alive);
  // First in line, so lastAliveAt is right before the client reports the loss.
  ws.prependListener("close", (code) => {
    clearInterval(timer);
    if (code !== 1006) alive(); // a real close frame: everything sent so far had arrived
    dead = true; // nothing left to check
  });
}

/** A wrong key or an empty balance: trying again cannot help. */
function isFatalConnectionError(error) {
  return error?.fatal === true || /\b(?:401|402|403)\b/.test(error?.message ?? "");
}

module.exports = { createConnectionRecovery, startHeartbeat, isFatalConnectionError, MAX_TRIES };
