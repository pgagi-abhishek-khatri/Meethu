import { useEffect, useState, useSyncExternalStore } from "react";
import { authClient, getGracePeriodRemainingMs, isWithinGracePeriod } from "../lib/auth";
import {
  assertAuthGenerationCurrent,
  commitValidatedAuthContext,
  getAuthRequestContextServerSnapshot,
  getAuthRequestContextSnapshot,
  getBoundSessionGeneration,
  getValidatedAuthGeneration,
  invalidateValidatedAuthContext,
  subscribeAuthRequestContext,
} from "../lib/authRequestContext";
import logger from "../utils/logger";
import { resetForAccountChange } from "../stores/noteStore";
import { useSettingsStore } from "../stores/settingsStore";

const RETRY_MS = 5000;

const useStaticSession = () => ({
  data: null,
  isPending: false,
  error: null,
  refetch: async () => null,
});

// One scope per window, however many components use this hook.
let appliedScope: { userId: string | null; generation: number } | null = null;
let applying: Promise<void> = Promise.resolve();

/** Tell main whose notes to show, then let requests use this session. */
async function applyAccountScope(userId: string | null, generation: number): Promise<void> {
  const settled =
    appliedScope?.userId === userId &&
    appliedScope.generation === generation &&
    (!userId || getValidatedAuthGeneration() === generation);
  if (settled) return;

  const result = await window.electronAPI?.setActiveAccountScope?.(userId, generation);
  if (!result?.success) {
    throw new Error(result?.error ?? "Could not establish the local account scope");
  }
  if (appliedScope && appliedScope.userId !== userId) resetForAccountChange();
  appliedScope = { userId, generation };

  if (userId) {
    await assertAuthGenerationCurrent(generation);
    if (!commitValidatedAuthContext(generation, userId)) {
      throw new Error("Resolved session no longer matches the active credential");
    }
  } else {
    invalidateValidatedAuthContext();
  }
  useSettingsStore.getState().setIsSignedIn(Boolean(userId));
}

export function useAuth() {
  const useSession = authClient?.useSession ?? useStaticSession;
  const { data: ambientSession, isPending, error: sessionError, refetch } = useSession();
  const authContext = useSyncExternalStore(
    subscribeAuthRequestContext,
    getAuthRequestContextSnapshot,
    getAuthRequestContextServerSnapshot
  );
  const [retry, setRetry] = useState(0);

  const ambientUser = ambientSession?.user ?? null;
  const ambientUserId = typeof ambientUser?.id === "string" ? ambientUser.id : null;
  // Not gated on sessionError: the binding survives a transient refetch failure
  // and is cleared on its own by a 401 or a credential-generation change.
  const boundGeneration = isPending ? null : getBoundSessionGeneration(ambientUserId);
  const sessionIsBound = boundGeneration != null;
  const userId = sessionIsBound ? ambientUserId : null;
  const gracePeriodActive = sessionIsBound && !userId && isWithinGracePeriod();
  const sessionResolutionFailed = Boolean(sessionError) || (!isPending && !sessionIsBound);
  const scopeReady = !userId || getValidatedAuthGeneration() === boundGeneration;
  // A failed refetch drops the validated context but not the binding: keep
  // showing the account instead of flashing to guest.
  const isSignedIn = Boolean(userId) && (scopeReady || Boolean(sessionError));
  // A session that cannot resolve counts as loaded (guest): the app works without an account.
  const isLoaded = !isPending && (sessionResolutionFailed || (scopeReady && !gracePeriodActive));

  useEffect(() => {
    if (!gracePeriodActive) return;
    const timer = window.setTimeout(
      () => setRetry((value) => value + 1),
      getGracePeriodRemainingMs() + 10
    );
    return () => window.clearTimeout(timer);
  }, [gracePeriodActive]);

  useEffect(() => {
    if (sessionError) invalidateValidatedAuthContext();
  }, [sessionError]);

  useEffect(() => {
    if (boundGeneration == null || gracePeriodActive || sessionResolutionFailed) return;
    let timer: number | undefined;
    let cancelled = false;
    applying = applying
      .then(() => (cancelled ? undefined : applyAccountScope(userId, boundGeneration)))
      .catch((error) => {
        invalidateValidatedAuthContext();
        logger.error("Could not apply the account scope", { error: String(error) }, "auth");
        if (!cancelled) timer = window.setTimeout(() => setRetry((value) => value + 1), RETRY_MS);
      });
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    authContext.revision,
    boundGeneration,
    gracePeriodActive,
    retry,
    sessionResolutionFailed,
    userId,
  ]);

  return {
    isSignedIn,
    isGracePeriodOnly: gracePeriodActive,
    isLoaded,
    session: sessionIsBound && (scopeReady || sessionError) ? ambientSession : null,
    user: isSignedIn ? ambientUser : null,
    refetch,
  };
}
