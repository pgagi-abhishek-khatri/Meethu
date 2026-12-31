// What the sign-in screens still share with the setup.
// The setup itself is OnboardingFlow.tsx; the account layer goes with the accounts rework.

/**
 * Resume drafts hold typed fields, and every write persists the whole session, so
 * the steps that own a text input write once per pause rather than per keystroke.
 */
export const RESUME_DRAFT_PERSIST_DELAY_MS = 400;

export type OnboardingAuthMode = "sign-in" | "sign-up" | null;

export interface OnboardingAuthDraft {
  authMode: OnboardingAuthMode;
  email: string;
  fullName: string;
  pendingVerificationEmail: string | null;
}

export interface OnboardingProgressState {
  /** Zero-based position among the counted steps. */
  index: number;
  /** Number of counted steps in the current route. */
  total: number;
}
