// Decides WHEN to look at the USER's screen during a meeting, and how often, in parallel with the card decider.
// Electron-free: capture and the D1 calls are injected. Nothing is polled on a clock while the screen does not matter.
//
//   capture()          -> { dataUrl, thumb?, cursor? } | null   thumb: tiny grey bitmap (Uint8Array) for change checks
//   askLook()          -> number 0..1                          D1, text only: would a look help the talk right now?
//   judge(frame)       -> { relevant, sensitive, pace, help }   D1 with the image (core/decision/screenshotCheck.js)
//
// Modes:
//   idle   no captures. A strong cue in the talk ("share my screen", "next slide") looks at once; other talk is
//          checked by askLook() at most every `askGapMs`, and a look follows when it is an even chance or better.
//   watch  something relevant is on screen and fairly still: look again after `watchMs`, doubling while nothing
//          changes (up to `watchMaxMs`); misses (irrelevant twice) drop back to idle.
//   burst  someone is moving through the screen: look every `burstMs` for up to `burstMaxMs`, then watch.
// Every look is compared with the last one first (thumbnail): an unchanged screen costs no D1 call.
// A sensitive frame is never kept. Cards never wait on the scout, except need() (a card that is about the screen).

const DEFAULTS = {
  askGapMs: 20000, // text-only "should we look?" at most this often
  askMinWords: 6, // ... and only after this many new words
  lookMin: 0.5, // askLook() at or above this takes a screenshot
  minGapMs: 2500, // never two captures closer than this (Wayland's portal flashes: the service raises it)
  watchMs: 15000,
  watchMaxMs: 60000,
  burstMs: 3000,
  burstMaxMs: 20000,
  missesToIdle: 2,
  changeMin: 0.01, // share of thumbnail cells that changed for a frame to count as new
  cellDelta: 24, // grey levels a cell must move to count as changed
  maxShotsPerMin: 12,
  maxJudgesPerMin: 8,
  maxFailures: 3,
  failBackoffMs: 30000,
  attachWatchMs: 90000, // a relevant frame rides along with cards this long while watching ...
  attachIdleMs: 30000, // ... and this long once the scout went idle
  needMaxAgeMs: 1500, // need(): a frame younger than this is good enough (a card about the screen wants the latest)
  needWaitMs: 4000, // need(): never hold a card longer than this
  helpMin: 0.85, // judge.help at or above this on a new frame: the engine may offer a card unasked
};

// Strong cues: someone points at, shares or moves through a screen. Words alone, no model.
const CUE =
  /\b(screen\s?shots?|(?:see|check|look at) (?:my|the) screen|share (?:my|the|your) screen|sharing (?:my|the) screen|(?:can|do) you (?:all |guys )?see (?:my|the|this|it)|as you can see|you can see (?:here|this|that|the)|on (?:my|the|your) screen|this (?:screen|slide|page|button|tab|section|chart|graph|table|layout|design|mockup|form|dashboard)|next slide|previous slide|scroll (?:down|up)|click (?:on|here|this)|let me show|i(?:'ll| will) show you|walk you through|over here|right here|in figma|figma|look at this)\b/i;

function thumbDiff(a, b, cellDelta) {
  if (!a || !b || a.length !== b.length || !a.length) return 1;
  let changed = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > cellDelta) changed++;
  return changed / a.length;
}

function createScreenScout({
  capture,
  askLook,
  judge,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onEvent = () => {},
  onHelp = () => {},
  log = () => {},
  config = {},
}) {
  const cfg = { ...DEFAULTS, ...config };
  cfg.burstMs = Math.max(cfg.burstMs, cfg.minGapMs);
  let running = false;
  let paused = false;
  let mode = "idle";
  let status = "idle"; // idle | ok | unavailable
  let timer = null;
  let inflight = null;
  let seq = 0;
  let last = null; // newest frame seen: { seq, at, seenAt, dataUrl, thumb, cursor, verdict }
  let good = null; // newest relevant, non-sensitive frame (what cards get)
  let lastShotAt = -Infinity;
  let lastAskAt = -Infinity;
  let asking = false;
  let wordsSinceAsk = 0;
  let failures = 0;
  let blockedUntil = -Infinity;
  let unchangedStreak = 0;
  let misses = 0;
  let burstUntil = 0;
  const shots = []; // capture times (rate cap)
  const judges = []; // judge times (rate cap)
  const stats = {
    shots: 0,
    judged: 0,
    unchanged: 0,
    asks: 0,
    looksFromAsk: 0,
    cues: 0,
    sensitive: 0,
  };

  // Judged by D1 and not private: the only frames that may leave this module.
  const safe = (f) => !!(f?.dataUrl && f.verdict && !f.verdict.failed && !f.verdict.sensitive);
  const recent = (list) => {
    const t = now();
    while (list.length && t - list[0] > 60000) list.shift();
    return list.length;
  };
  const publish = (extra = {}) =>
    onEvent({
      type: "screen",
      mode,
      status,
      at: last?.seenAt ?? 0,
      relevant: !!good && good === last,
      sensitive: !!last?.verdict?.sensitive && !last.verdict.failed,
      ...extra,
    });
  const setMode = (next, why) => {
    if (next === mode) return;
    log({ type: "screen_mode", from: mode, to: next, why });
    mode = next;
    if (next === "burst") burstUntil = now() + cfg.burstMaxMs;
    if (next !== "burst") burstUntil = 0;
    if (next === "idle") unchangedStreak = 0;
  };

  function schedule() {
    clearTimer(timer);
    timer = null;
    if (!running || paused || mode === "idle") return;
    let wait;
    if (mode === "burst" && now() < burstUntil) wait = cfg.burstMs;
    else {
      if (mode === "burst") setMode("watch", "burst_over");
      wait = Math.min(cfg.watchMs * 2 ** unchangedStreak, cfg.watchMaxMs);
    }
    timer = setTimer(() => {
      timer = null;
      void look("pace");
    }, wait);
    timer?.unref?.();
  }

  // A screen the USER needs help with (an error, a stuck form) matters even when the talk never names it.
  const useful = (v) => !!v && !v.sensitive && (v.relevant || (v.help ?? 0) >= cfg.helpMin);
  function afterVerdict(v, changed) {
    if (!changed) {
      unchangedStreak++;
      // A burst on a screen that stopped moving is a watch.
      if (mode === "burst" && unchangedStreak >= 2) setMode("watch", "still");
      return;
    }
    unchangedStreak = 0;
    if (!v) return; // D1 failed: keep the pace we had
    if (useful(v)) {
      misses = 0;
      if (v.pace === "fast") setMode("burst", "fast");
      else if (mode !== "watch") setMode("watch", v.pace); // still now (slow), or nothing moving to follow (stop)
      return;
    }
    if (mode !== "idle" && ++misses >= cfg.missesToIdle) {
      misses = 0;
      setMode("idle", v.sensitive ? "sensitive" : "not_relevant");
    }
  }

  let deferred = null; // { promise, timer }: one look waiting for the gap to pass
  function lookLater(reason) {
    if (!deferred) {
      let resolve;
      const promise = new Promise((r) => (resolve = r));
      const timer = setTimer(
        () => {
          deferred = null;
          look(reason).then(resolve, () => resolve(null));
        },
        Math.max(0, lastShotAt + cfg.minGapMs - now())
      );
      deferred = { promise, timer, resolve };
    }
    return deferred.promise;
  }

  // One look: capture, compare, judge only what changed. Single-flight; callers share the result.
  function look(reason) {
    if (inflight) return inflight;
    if (!running) return Promise.resolve(null);
    const t = now();
    if (t < blockedUntil) return Promise.resolve(null);
    if (recent(shots) >= cfg.maxShotsPerMin) {
      schedule();
      return Promise.resolve(null);
    }
    if (t - lastShotAt < cfg.minGapMs) return lookLater(reason); // asked too soon after the last shot: right after the gap
    lastShotAt = t;
    shots.push(t);
    inflight = (async () => {
      let shot = null;
      try {
        shot = await capture();
      } catch {
        shot = null;
      }
      if (!running) return null;
      if (!shot?.dataUrl) {
        if (++failures >= cfg.maxFailures) {
          status = "unavailable";
          blockedUntil = now() + cfg.failBackoffMs;
          setMode("idle", "capture_failed");
          publish();
        }
        log({ type: "screen_look", reason, ok: false });
        return null;
      }
      failures = 0;
      status = "ok";
      stats.shots++;
      const at = now();
      const diff = last
        ? shot.thumb && last.thumb
          ? thumbDiff(last.thumb, shot.thumb, cfg.cellDelta)
          : shot.dataUrl === last.dataUrl
            ? 0
            : 1
        : 1;
      const same = last && diff < cfg.changeMin;
      if (same && !last.verdict?.failed) {
        last.seenAt = at;
        last.cursor = shot.cursor ?? last.cursor;
        // "Same screen" is judged on a 64x36 grey thumbnail, so small edits (a line of text, a cursor) pass as
        // unchanged: the card must still get the NEWEST pixels, never the older picture under a new timestamp.
        // The thumbnail stays the old baseline so slow drift still adds up to a change. (A private frame has none.)
        if (last.dataUrl) last.dataUrl = shot.dataUrl;
        stats.unchanged++;
        afterVerdict(last.verdict, false);
        log({ type: "screen_look", reason, changed: false, diff: Number(diff.toFixed(3)), mode });
        publish();
        return last;
      }
      // Same screen whose last judgement failed: judged again (it was never handed on).
      const frame = same
        ? Object.assign(last, {
            seenAt: at,
            dataUrl: shot.dataUrl,
            cursor: shot.cursor ?? last.cursor,
            verdict: null,
          })
        : {
            seq: ++seq,
            at,
            seenAt: at,
            dataUrl: shot.dataUrl,
            thumb: shot.thumb ?? null,
            cursor: shot.cursor ?? null,
            verdict: null,
          };
      last = frame;
      let v = null;
      if (recent(judges) < cfg.maxJudgesPerMin) {
        judges.push(now());
        try {
          v = await judge(frame, reason);
          stats.judged++;
        } catch (error) {
          log({
            type: "screen_judge_error",
            error: error?.code ?? String(error?.message ?? error),
          });
          v = null;
        }
      }
      if (!running) return null;
      // No verdict = no proof it is safe: it is not handed on (fail closed), but the pace stays.
      frame.verdict = v ?? { relevant: false, sensitive: false, pace: null, help: 0, failed: true };
      if (v?.sensitive) {
        frame.dataUrl = null; // never kept, never sent
        stats.sensitive++;
      }
      // The newest frame decides what cards see: a screen that moved to something unrelated hides the old one.
      if (last === frame) good = safe(frame) && useful(v) ? frame : null;
      afterVerdict(v, true);
      log({
        type: "screen_look",
        reason,
        changed: true,
        diff: Number(diff.toFixed(3)),
        verdict: v,
        mode,
      });
      publish();
      if (good === frame && (v.help ?? 0) >= cfg.helpMin) {
        try {
          onHelp(frame, v);
        } catch (error) {
          log({ type: "screen_help_error", error: String(error?.message ?? error) });
        }
      }
      return frame;
    })().finally(() => {
      inflight = null;
      schedule();
    });
    return inflight;
  }

  return {
    start() {
      if (running) return;
      running = true;
      paused = false;
      status = "idle";
      publish();
    },
    stop() {
      running = false;
      clearTimer(timer);
      timer = null;
      if (deferred) {
        clearTimer(deferred.timer);
        deferred.resolve(null);
        deferred = null;
      }
      last = null;
      good = null;
      mode = "idle";
      status = "idle";
    },
    pause(v) {
      paused = !!v;
      if (paused) {
        clearTimer(timer);
        timer = null;
      } else schedule();
    },
    // A final line of the meeting. Cheap words first; D1 only when idle and enough was said.
    onTalk(text) {
      if (!running || paused) return;
      const words = (String(text).match(/\S+/g) ?? []).length;
      if (CUE.test(text)) {
        stats.cues++;
        // In a burst the timer already looks every few seconds: a cue there extends it instead.
        if (mode === "burst") burstUntil = Math.max(burstUntil, now() + cfg.burstMaxMs);
        void look("cue");
        return;
      }
      if (mode !== "idle") return; // watching already: the pace decides
      wordsSinceAsk += words;
      if (asking || wordsSinceAsk < cfg.askMinWords || now() - lastAskAt < cfg.askGapMs) return;
      if (status === "unavailable" && now() < blockedUntil) return;
      asking = true;
      lastAskAt = now();
      wordsSinceAsk = 0;
      stats.asks++;
      Promise.resolve()
        .then(() => askLook())
        .then(
          (p) => {
            log({ type: "screen_ask", p: typeof p === "number" ? Number(p.toFixed(2)) : null });
            if (running && !paused && typeof p === "number" && p >= cfg.lookMin) {
              stats.looksFromAsk++;
              void look("talk");
            }
          },
          (error) =>
            log({ type: "screen_ask_error", error: error?.code ?? String(error?.message ?? error) })
        )
        .finally(() => {
          asking = false;
        });
    },
    // For a card that is about the screen: the newest non-sensitive frame, fresh, waited for at most needWaitMs.
    async need({ maxAgeMs = cfg.needMaxAgeMs, waitMs = cfg.needWaitMs } = {}) {
      if (!running) return null;
      if (safe(last) && now() - last.seenAt <= maxAgeMs) return last;
      let t;
      const timeout = new Promise((r) => {
        t = setTimer(() => r(null), waitMs);
      });
      await Promise.race([look("card"), timeout]);
      clearTimer(t);
      // A card about the screen takes the newest safe frame even when D1 judged it off-topic for the talk;
      // while the newest is still being judged, the last good one (the card is told a newer one is coming).
      if (safe(last)) return last;
      return last && !last.verdict && safe(good) ? good : null;
    },
    // What a card gets without asking: the newest relevant frame, while it is recent.
    current() {
      // The newest frame decides; one still being judged leaves the last good frame in place meanwhile.
      const pending = !!last && !last.verdict;
      if (!safe(good) || (good !== last && !pending)) return null;
      const age = now() - good.seenAt;
      return age <= (mode === "idle" ? cfg.attachIdleMs : cfg.attachWatchMs) ? good : null;
    },
    snapshot() {
      const t = now();
      return {
        mode,
        status,
        seq: last?.seq ?? 0,
        lastLookAgoMs: last ? t - last.seenAt : null,
        stillMs: last ? t - last.at : 0, // how long the screen has looked the same
        stats: { ...stats },
      };
    },
    isRunning: () => running,
  };
}

module.exports = { createScreenScout, thumbDiff, CUE, DEFAULTS };
