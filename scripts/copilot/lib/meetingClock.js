// A meeting clock for replays: it runs at real speed while `busy()` (a model call, a card being written) and jumps to the
// next event when nothing is going on, so a 15 minute meeting plays in a minute or two with true latencies.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// `background()`: only slow side work is pending (the summary, the notes list): the clock runs faster, never jumps.
function createMeetingClock({ start, busy, background = () => false, settleMs = 15 }) {
  let t = start;
  let seq = 0;
  let timers = [];
  const now = () => t;
  return {
    now,
    setTimer(fn, ms) {
      timers.push({ id: ++seq, at: t + Math.max(0, ms || 0), run: fn });
      return seq;
    },
    clearTimer(id) {
      timers = timers.filter((x) => x.id !== id);
    },
    // Runs every event and timer in order until `tailMs` after the last event.
    async play(events, tailMs = 0) {
      for (const e of events) timers.push({ id: ++seq, ...e });
      const end = Math.max(...events.map((e) => e.at)) + tailMs;
      let real = Date.now();
      let idleSince = real;
      while (t < end) {
        await sleep(5);
        const r = Date.now();
        if (busy()) {
          t += r - real;
          idleSince = r;
        } else if (background()) {
          t += (r - real) * 20;
        } else if (r - idleSince >= settleMs) t = Math.max(t, Math.min(end, ...timers.map((x) => x.at)));
        real = r;
        for (;;) {
          const due = timers.filter((x) => x.at <= t).sort((a, b) => a.at - b.at || a.id - b.id)[0];
          if (!due) break;
          timers = timers.filter((x) => x !== due);
          due.run();
          idleSince = Date.now(); // whatever it started gets a moment to reach the network
        }
      }
    },
  };
}

// Only the summary and the notes list are side work. Everything else (decider, embeddings, lookup plan, card, check) is
// waited for at real speed. Told apart by prompt, not by model: they all run on the same one.
const SIDE_WORK = /"content":"You keep a (?:running summary|private ledger) of a live meeting/;

// Counts requests in flight, those that hold up a card apart from the side work, from the call until the answer has been read (or dropped).
function trackFetches() {
  const real = globalThis.fetch;
  const n = { front: 0, back: 0 };
  globalThis.fetch = async (...args) => {
    const front = !SIDE_WORK.test(String(args[1]?.body ?? ""));
    const kind = front ? "front" : "back";
    n[kind]++;
    let open = true;
    const end = () => {
      if (open) n[kind]--;
      open = false;
    };
    args[1]?.signal?.addEventListener("abort", end, { once: true });
    try {
      const res = await real(...args);
      if (!res.body) {
        end();
        return res;
      }
      const reader = res.body.getReader();
      const body = new ReadableStream({
        async pull(ctrl) {
          try {
            const { done, value } = await reader.read();
            if (!done) return ctrl.enqueue(value);
            end();
            ctrl.close();
          } catch (error) {
            end();
            ctrl.error(error);
          }
        },
        cancel(why) {
          end();
          return reader.cancel(why);
        },
      });
      return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
    } catch (error) {
      end();
      throw error;
    }
  };
  return { active: () => n.front, background: () => n.back > 0 };
}

module.exports = { createMeetingClock, trackFetches };
