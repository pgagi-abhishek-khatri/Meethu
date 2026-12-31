// Every start and stop runs through one queue, so one operation that never settles (a hung socket,
// a stuck worker) would block every later meeting forever. Each is therefore capped: past the cap the
// session is dropped, `onTimeout(kind, sessionId)` lets the host release what the operation held, and
// the queue moves on.
//
// onStarted runs once a start really succeeded, inside the same queue as stops: a retired
// session's stop always finishes before it, so whatever it begins can't be ended by that stop.
function createMeetingTranscriptionLifecycle({
  start,
  stop,
  onError = () => {},
  onStarted = () => {},
  onTimeout = () => {},
  startTimeoutMs = 45_000,
  stopTimeoutMs = 25_000,
}) {
  const withTimeout = (promise, ms) => {
    if (!(ms > 0)) return Promise.resolve(promise).then((value) => ({ timedOut: false, value }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ timedOut: true }), ms);
      Promise.resolve(promise).then(
        (value) => {
          clearTimeout(timer);
          resolve({ timedOut: false, value });
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        }
      );
    });
  };
  const runTimeoutHook = async (kind, sessionId) => {
    try {
      await onTimeout(kind, sessionId);
    } catch (error) {
      onError(error, sessionId);
    }
  };

  let operationTail = Promise.resolve();
  const sessions = new Map();

  const enqueue = (operation) => {
    const pending = operationTail.then(operation, operation);
    operationTail = pending.then(
      () => undefined,
      () => undefined
    );
    return pending;
  };

  const detachOwnerListeners = (session) => {
    if (!session.ownerLossHandler) return;

    session.ownerWebContents?.removeListener?.("destroyed", session.ownerLossHandler);
    session.ownerWebContents?.removeListener?.("render-process-gone", session.ownerLossHandler);
    session.ownerWebContents?.removeListener?.(
      "did-start-navigation",
      session.ownerNavigationHandler
    );
    session.ownerLossHandler = null;
    session.ownerNavigationHandler = null;
  };

  const removeSession = (session) => {
    detachOwnerListeners(session);
    if (sessions.get(session.sessionId) === session) {
      sessions.delete(session.sessionId);
    }
  };

  const resolveSession = (expectedSessionId) => {
    if (expectedSessionId != null) return sessions.get(expectedSessionId) ?? null;
    return sessions.values().next().value ?? null;
  };

  const stopSession = (expectedSessionId) => {
    const session = resolveSession(expectedSessionId);
    if (!session) {
      return Promise.resolve({ success: false, reason: "stale-session" });
    }
    if (session.stopPromise) return session.stopPromise;

    session.stopRequested = true;
    session.state = "stopping";
    session.stopPromise = enqueue(async () => {
      try {
        if (!session.startSucceeded) return { success: true };
        const limit = typeof stopTimeoutMs === "function" ? stopTimeoutMs() : stopTimeoutMs;
        const { timedOut, value } = await withTimeout(stop(session.sessionId), limit);
        if (!timedOut) return value;
        await runTimeoutHook("stop", session.sessionId);
        return { success: false, error: "Stop timed out", reason: "timeout" };
      } finally {
        removeSession(session);
      }
    });
    return session.stopPromise;
  };

  const startSession = ({ sessionId, ownerWebContents, options }) => {
    // A renderer that reloads mid-recording forgets its session while this side
    // keeps capturing. The same owner asking to start again can only mean that,
    // so retire its stale sessions instead of refusing every start until restart.
    for (const session of sessions.values()) {
      if (
        ownerWebContents &&
        session.ownerWebContents === ownerWebContents &&
        session.state !== "stopping"
      ) {
        void stopSession(session.sessionId).catch((error) => onError(error, session.sessionId));
      }
    }
    const operationInProgress = [...sessions.values()].some(
      (session) => session.state !== "stopping"
    );
    if (operationInProgress || sessions.has(sessionId)) {
      return Promise.resolve({ success: false, error: "Operation in progress" });
    }

    const session = {
      sessionId,
      ownerWebContents,
      state: "queued",
      startSucceeded: false,
      stopRequested: false,
      stopPromise: null,
      ownerLossHandler: null,
      ownerNavigationHandler: null,
    };
    sessions.set(sessionId, session);

    const startPromise = enqueue(async () => {
      if (session.stopRequested) {
        removeSession(session);
        return { success: false, error: "Start canceled", reason: "canceled", sessionId };
      }

      session.state = "starting";
      try {
        const { timedOut, value: result } = await withTimeout(
          start({ sessionId, ownerWebContents, options }),
          startTimeoutMs
        );
        if (timedOut) {
          removeSession(session);
          await runTimeoutHook("start", sessionId);
          return { success: false, error: "Start timed out", reason: "timeout", sessionId };
        }
        session.startSucceeded = result?.success === true;
        if (!session.startSucceeded) {
          removeSession(session);
        } else if (!session.stopRequested) {
          session.state = "active";
          try {
            onStarted(sessionId);
          } catch (error) {
            onError(error, sessionId);
          }
        }
        return result;
      } catch (error) {
        removeSession(session);
        throw error;
      }
    });

    const handleOwnerLoss = () => {
      void stopSession(sessionId).catch((error) => {
        onError(error, sessionId);
      });
    };
    // A main-frame navigation (reload, onboarding restart) replaces the renderer
    // that owns the session, so it counts as owner loss too.
    const handleOwnerNavigation = (details) => {
      if (!details?.isMainFrame || details?.isSameDocument) return;
      handleOwnerLoss();
    };
    session.ownerLossHandler = handleOwnerLoss;
    session.ownerNavigationHandler = handleOwnerNavigation;
    ownerWebContents?.once?.("destroyed", handleOwnerLoss);
    ownerWebContents?.once?.("render-process-gone", handleOwnerLoss);
    ownerWebContents?.on?.("did-start-navigation", handleOwnerNavigation);

    if (ownerWebContents?.isDestroyed?.()) {
      handleOwnerLoss();
    }

    return startPromise;
  };

  return { startSession, stopSession };
}

module.exports = createMeetingTranscriptionLifecycle;
