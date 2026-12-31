const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const createMeetingTranscriptionLifecycle = require("../../src/helpers/meetingTranscriptionLifecycle");

function createDeferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function createOwnerWebContents() {
  const ownerWebContents = new EventEmitter();
  ownerWebContents.isDestroyed = () => false;
  return ownerWebContents;
}

test("a stop requested during startup waits for startup and tears down that session", async () => {
  const startDeferred = createDeferred();
  const events = [];
  let captureActive = false;
  const lifecycle = createMeetingTranscriptionLifecycle({
    start: async ({ sessionId }) => {
      events.push(`start:${sessionId}:begin`);
      captureActive = true;
      await startDeferred.promise;
      events.push(`start:${sessionId}:end`);
      return { success: true, sessionId };
    },
    stop: async (sessionId) => {
      events.push(`stop:${sessionId}`);
      captureActive = false;
      return { success: true };
    },
  });

  const startPromise = lifecycle.startSession({
    sessionId: "meeting-1",
    ownerWebContents: createOwnerWebContents(),
    options: {},
  });
  await Promise.resolve();
  const stopPromise = lifecycle.stopSession("meeting-1");

  assert.equal(captureActive, true);
  assert.deepEqual(events, ["start:meeting-1:begin"]);

  startDeferred.resolve();
  assert.equal((await startPromise).success, true);
  assert.equal((await stopPromise).success, true);

  assert.equal(captureActive, false);
  assert.deepEqual(events, ["start:meeting-1:begin", "start:meeting-1:end", "stop:meeting-1"]);
});

test("owner loss during startup tears down after the deferred start settles", async () => {
  const startDeferred = createDeferred();
  const stopCompleted = createDeferred();
  const ownerWebContents = createOwnerWebContents();
  let captureActive = false;
  let countdownVisible = false;
  const lifecycle = createMeetingTranscriptionLifecycle({
    start: async ({ sessionId }) => {
      captureActive = true;
      countdownVisible = true;
      await startDeferred.promise;
      return { success: true, sessionId };
    },
    stop: async () => {
      captureActive = false;
      countdownVisible = false;
      stopCompleted.resolve();
      return { success: true };
    },
  });

  const startPromise = lifecycle.startSession({
    sessionId: "meeting-1",
    ownerWebContents,
    options: {},
  });
  await Promise.resolve();
  ownerWebContents.emit("destroyed");
  startDeferred.resolve();

  await startPromise;
  await stopCompleted.promise;
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(captureActive, false);
  assert.equal(countdownVisible, false);
  assert.equal(ownerWebContents.listenerCount("destroyed"), 0);
  assert.equal(ownerWebContents.listenerCount("render-process-gone"), 0);
});

for (const ownerLossEvent of ["destroyed", "render-process-gone"]) {
  test(`${ownerLossEvent} tears down an active session without renderer cooperation`, async () => {
    const stopCompleted = createDeferred();
    const ownerWebContents = createOwnerWebContents();
    let captureActive = false;
    let countdownVisible = false;
    const lifecycle = createMeetingTranscriptionLifecycle({
      start: async ({ sessionId }) => {
        captureActive = true;
        countdownVisible = true;
        return { success: true, sessionId };
      },
      stop: async () => {
        captureActive = false;
        countdownVisible = false;
        stopCompleted.resolve();
        return { success: true };
      },
    });

    await lifecycle.startSession({
      sessionId: "meeting-1",
      ownerWebContents,
      options: {},
    });
    ownerWebContents.emit(ownerLossEvent, {}, { reason: "crashed" });
    await stopCompleted.promise;
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(captureActive, false);
    assert.equal(countdownVisible, false);
    assert.equal(ownerWebContents.listenerCount("destroyed"), 0);
    assert.equal(ownerWebContents.listenerCount("render-process-gone"), 0);
  });
}

test("a main-frame navigation of the owner tears down the session; same-document does not", async () => {
  const stopCompleted = createDeferred();
  const ownerWebContents = createOwnerWebContents();
  let stopCalls = 0;
  const lifecycle = createMeetingTranscriptionLifecycle({
    start: async ({ sessionId }) => ({ success: true, sessionId }),
    stop: async () => {
      stopCalls += 1;
      stopCompleted.resolve();
      return { success: true };
    },
  });

  await lifecycle.startSession({ sessionId: "meeting-1", ownerWebContents, options: {} });
  ownerWebContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
  ownerWebContents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
  await Promise.resolve();
  assert.equal(stopCalls, 0);

  ownerWebContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  await stopCompleted.promise;
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(stopCalls, 1);
  assert.equal(ownerWebContents.listenerCount("did-start-navigation"), 0);
});

test("a restart from the same owner retires its stale session instead of being refused", async () => {
  const ownerWebContents = createOwnerWebContents();
  const otherOwner = createOwnerWebContents();
  const stopped = [];
  const lifecycle = createMeetingTranscriptionLifecycle({
    start: async ({ sessionId }) => ({ success: true, sessionId }),
    stop: async (sessionId) => {
      stopped.push(sessionId);
      return { success: true };
    },
  });

  await lifecycle.startSession({ sessionId: "meeting-1", ownerWebContents, options: {} });
  const refused = await lifecycle.startSession({
    sessionId: "meeting-2",
    ownerWebContents: otherOwner,
    options: {},
  });
  assert.deepEqual(refused, { success: false, error: "Operation in progress" });

  const restarted = await lifecycle.startSession({
    sessionId: "meeting-3",
    ownerWebContents,
    options: {},
  });
  assert.equal(restarted.success, true);
  assert.deepEqual(stopped, ["meeting-1"]);
});

test("a replacement start waits for a deferred accepted stop to finish", async () => {
  const stopDeferred = createDeferred();
  const oldOwner = createOwnerWebContents();
  const newOwner = createOwnerWebContents();
  const starts = [];
  const stops = [];
  let activeCaptureSessionId = null;
  const lifecycle = createMeetingTranscriptionLifecycle({
    start: async ({ sessionId }) => {
      starts.push(sessionId);
      activeCaptureSessionId = sessionId;
      return { success: true, sessionId };
    },
    stop: async (sessionId) => {
      stops.push(sessionId);
      await stopDeferred.promise;
      activeCaptureSessionId = null;
      return { success: true };
    },
  });

  await lifecycle.startSession({
    sessionId: "meeting-1",
    ownerWebContents: oldOwner,
    options: {},
  });
  const stopPromise = lifecycle.stopSession("meeting-1");
  await Promise.resolve();
  const replacementPromise = lifecycle.startSession({
    sessionId: "meeting-2",
    ownerWebContents: newOwner,
    options: {},
  });
  await Promise.resolve();

  assert.deepEqual(starts, ["meeting-1"]);
  assert.deepEqual(stops, ["meeting-1"]);
  assert.equal(activeCaptureSessionId, "meeting-1");

  stopDeferred.resolve();
  await stopPromise;
  assert.equal((await replacementPromise).success, true);

  assert.deepEqual(starts, ["meeting-1", "meeting-2"]);
  assert.equal(activeCaptureSessionId, "meeting-2");
  assert.equal(oldOwner.listenerCount("destroyed"), 0);
  assert.equal(oldOwner.listenerCount("render-process-gone"), 0);
  assert.equal(newOwner.listenerCount("destroyed"), 1);
  assert.equal(newOwner.listenerCount("render-process-gone"), 1);

  oldOwner.emit("destroyed");
  await Promise.resolve();
  assert.deepEqual(stops, ["meeting-1"]);
  assert.equal(activeCaptureSessionId, "meeting-2");
});

test("onStarted runs only after a successful start, never after a failed one", async () => {
  const started = [];
  const lifecycle = createMeetingTranscriptionLifecycle({
    start: async ({ sessionId }) =>
      sessionId === "bad"
        ? { success: false, error: "No Soniox API key configured" }
        : { success: true, sessionId },
    stop: async () => ({ success: true }),
    onStarted: (sessionId) => started.push(sessionId),
  });

  const failed = await lifecycle.startSession({
    sessionId: "bad",
    ownerWebContents: createOwnerWebContents(),
    options: {},
  });
  assert.equal(failed.success, false);
  assert.deepEqual(started, [], "a failed start must not begin the copilot");

  await lifecycle.startSession({
    sessionId: "good",
    ownerWebContents: createOwnerWebContents(),
    options: {},
  });
  assert.deepEqual(started, ["good"]);
});

test("a retired session's stop finishes before the new session's onStarted", async () => {
  const events = [];
  const owner = createOwnerWebContents();
  const lifecycle = createMeetingTranscriptionLifecycle({
    start: async ({ sessionId }) => ({ success: true, sessionId }),
    stop: async (sessionId) => {
      await new Promise((r) => setTimeout(r, 5));
      events.push(`stop:${sessionId}`); // the copilot's endSession runs here
      return { success: true };
    },
    onStarted: (sessionId) => events.push(`begin:${sessionId}`),
  });

  await lifecycle.startSession({ sessionId: "old", ownerWebContents: owner, options: {} });
  // The same renderer reloads and starts again: the old session is retired first.
  await lifecycle.startSession({ sessionId: "new", ownerWebContents: owner, options: {} });

  assert.deepEqual(events, ["begin:old", "stop:old", "begin:new"]);
});

test("a start that never settles times out, releases the host and lets the next meeting start", async () => {
  const timeouts = [];
  const lifecycle = createMeetingTranscriptionLifecycle({
    startTimeoutMs: 20,
    start: ({ sessionId }) =>
      sessionId === "hung" ? new Promise(() => {}) : Promise.resolve({ success: true }),
    stop: async () => ({ success: true }),
    onTimeout: (kind, sessionId) => timeouts.push(`${kind}:${sessionId}`),
  });

  const hung = await lifecycle.startSession({
    sessionId: "hung",
    ownerWebContents: createOwnerWebContents(),
    options: {},
  });
  assert.equal(hung.success, false);
  assert.equal(hung.reason, "timeout");

  const next = await lifecycle.startSession({
    sessionId: "next",
    ownerWebContents: createOwnerWebContents(),
    options: {},
  });
  assert.equal(next.success, true);
  assert.deepEqual(timeouts, ["start:hung"]);
});

test("a stop that never settles times out instead of blocking the queue", async () => {
  const timeouts = [];
  const lifecycle = createMeetingTranscriptionLifecycle({
    stopTimeoutMs: 20,
    start: async () => ({ success: true }),
    stop: () => new Promise(() => {}),
    onTimeout: (kind, sessionId) => timeouts.push(`${kind}:${sessionId}`),
  });

  await lifecycle.startSession({
    sessionId: "m1",
    ownerWebContents: createOwnerWebContents(),
    options: {},
  });
  const stopped = await lifecycle.stopSession("m1");
  assert.equal(stopped.reason, "timeout");

  const again = await lifecycle.startSession({
    sessionId: "m2",
    ownerWebContents: createOwnerWebContents(),
    options: {},
  });
  assert.equal(again.success, true);
  assert.deepEqual(timeouts, ["stop:m1"]);
});
