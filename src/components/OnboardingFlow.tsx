import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import OnboardingShell, { OnboardingStepHeader } from "./onboarding/OnboardingShell";
import CompactPermissionsStep from "./onboarding/CompactPermissionsStep";
import CalendarConnectionsStep from "./onboarding/CalendarConnectionsStep";
import IntroStep, { SignInHero } from "./onboarding/IntroStep";
import AccountSignIn from "./AccountSignIn";
import { useMeethuAccount } from "../hooks/useMeethuAccount";
import { useSettingsStore } from "../stores/settingsStore";
import { ONBOARDING_STEP_KEY } from "./onboarding/onboardingStep";
import { OpenRouterKeySection } from "./copilot/CopilotSettingsTab";
import { useCopilotSettings } from "./copilot/CopilotFields";
import { useMeetingAudio } from "./copilot/CopilotOverview";
import { MeetingTranscriptionPanel } from "./settings/MeetingSettings";
import { AlertDialog } from "./ui/dialog";
import { LEAVES_THIS_COMPUTER } from "../config/leavesThisComputer";
import { usePermissions } from "../hooks/usePermissions";
import { useScreenRecordingPermission } from "../hooks/useScreenRecordingPermission";
import { useSystemAudioPermission } from "../hooks/useSystemAudioPermission";

const STEPS = [
  "welcome",
  "listen",
  "help",
  "signin",
  "openrouter",
  "transcription",
  "permissions",
  "calendar",
] as const;
type StepId = (typeof STEPS)[number];

// Resumes on the saved step: macOS asks to relaunch after the Screen Recording grant.
function savedStep(): StepId {
  const saved = localStorage.getItem(ONBOARDING_STEP_KEY) as StepId;
  return STEPS.includes(saved) ? saved : STEPS[0];
}

// Settings cannot be opened during setup, so the privacy section's list unfolds here.
function LeavesThisComputerNotice() {
  const { t } = useTranslation();
  return (
    <div className="mb-4 rounded-xl border border-border/70 p-3 text-xs text-muted-foreground">
      <p className="font-medium text-foreground">{t("onboarding.meethu.leaves.title")}</p>
      <p className="mt-1">{t("onboarding.meethu.leaves.body")}</p>
      <details className="mt-1">
        <summary className="cursor-pointer text-primary">
          {t("onboarding.meethu.leaves.more")}
        </summary>
        <ul className="mt-2 space-y-1.5">
          {LEAVES_THIS_COMPUTER.map((id) => (
            <li key={id}>
              <span className="font-medium text-foreground">
                {t(`leavesThisComputer.${id}.label`)}.
              </span>{" "}
              {t(`leavesThisComputer.${id}.text`)}
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

interface OnboardingFlowProps {
  onComplete: () => void;
}

export default function OnboardingFlow({ onComplete }: OnboardingFlowProps) {
  const { t } = useTranslation();
  const [step, setStep] = useState(savedStep);
  const [finishing, setFinishing] = useState(false);
  const [alert, setAlert] = useState<{ title: string; description?: string } | null>(null);
  // Sign-in is offered only by a build that knows the key server.
  const { account } = useMeethuAccount();
  // A calendar already connected (the company sign-in does it) is not asked for again.
  const calendarLinked = useSettingsStore(
    (s) => s.gcalAccounts.length > 0 || s.mcalAccounts.length > 0
  );
  const steps = STEPS.filter(
    (id) =>
      (id !== "signin" || account?.available !== false) &&
      // Never drop the screen being looked at, e.g. right after connecting on it.
      (id !== "calendar" || !calendarLinked || step === "calendar")
  );
  const index = steps.indexOf(step);
  const { settings: copilot, update: updateCopilot } = useCopilotSettings();
  const speech = useMeetingAudio();
  const notReady =
    (step === "openrouter" && !copilot?.hasKey) || (step === "transcription" && !speech.ok);
  const permissions = usePermissions((dialog) =>
    setAlert({ title: dialog.title, description: dialog.description })
  );
  const systemAudio = useSystemAudioPermission();
  const screen = useScreenRecordingPermission();

  // A key saved on this screen moves on by itself. Coming back to the screen with one does not.
  const hadKey = useRef(copilot?.hasKey);
  useEffect(() => {
    if (hadKey.current === false && copilot?.hasKey && step === "openrouter") {
      setStep("transcription");
    }
    hadKey.current = copilot?.hasKey;
  }, [copilot?.hasKey, step]);

  useEffect(() => {
    void window.electronAPI?.setOnboardingActive?.(true);
  }, []);

  useEffect(() => {
    localStorage.setItem(ONBOARDING_STEP_KEY, step);
    void window.electronAPI?.setOnboardingWindowMode?.(
      step === "permissions" ? "compact" : "expanded"
    );
  }, [step]);

  const finish = async () => {
    setFinishing(true);
    try {
      await window.electronAPI?.saveAllKeysToEnv?.();
      await window.electronAPI?.setOnboardingWindowMode?.("restore");
    } finally {
      localStorage.removeItem(ONBOARDING_STEP_KEY);
      // No accounts yet: nothing to sign in to, so the sign-in gate never shows.
      localStorage.setItem("authenticationSkipped", "true");
      localStorage.setItem("skipAuth", "true");
      localStorage.setItem("onboardingCompleted", "true");
      onComplete();
    }
  };

  const back = index > 0 ? () => setStep(steps[index - 1]) : undefined;
  const next = () => (index < steps.length - 1 ? setStep(steps[index + 1]) : void finish());

  const alertDialog = (
    <AlertDialog
      open={alert !== null}
      onOpenChange={(open) => !open && setAlert(null)}
      title={alert?.title ?? ""}
      description={alert?.description}
      onOk={() => setAlert(null)}
    />
  );

  if (step === "permissions") {
    return (
      <>
        <OnboardingShell compact stepKey={step}>
          <CompactPermissionsStep
            permissions={permissions}
            systemAudio={systemAudio}
            screenContext={{
              enabled: copilot?.screenWatch !== false,
              granted: screen.granted,
              needsRelaunch: screen.needsRelaunch,
              // Allowing it here is what turns screen looking on.
              request: async () => {
                await updateCopilot({ screenWatch: true });
                return screen.request();
              },
            }}
            onBack={back}
            onContinue={next}
          />
        </OnboardingShell>
        {alertDialog}
      </>
    );
  }

  const intro = step === "welcome" || step === "listen" || step === "help";
  const textKey = intro ? `onboarding.meethu.intro.${step}` : `onboarding.meethu.${step}`;
  const body = {
    welcome: <IntroStep page="welcome" />,
    listen: <IntroStep page="listen" />,
    help: <IntroStep page="help" />,
    // Signed in, there are no keys to type: straight to permissions.
    signin: (
      <SignInHero>
        <AccountSignIn onSignedIn={() => setStep("permissions")} />
      </SignInHero>
    ),
    openrouter: <OpenRouterKeySection setup />,
    transcription: <MeetingTranscriptionPanel />,
    calendar: <CalendarConnectionsStep />,
  }[step];

  return (
    <>
      <OnboardingShell
        stepKey={step}
        onBack={back}
        onContinue={next}
        onSkip={notReady ? next : undefined}
        skipLabel={t("onboarding.meethu.skipForNow")}
        continueLabel={
          step === "calendar"
            ? t("onboarding.meethu.finish")
            : step === "signin"
              ? t("account.ownKeys")
              : undefined
        }
        continueDisabled={notReady}
        continueLoading={finishing}
        progress={{ index, total: steps.length }}
      >
        <div className="flex h-full min-h-0 w-full max-w-2xl flex-col gap-6">
          <OnboardingStepHeader
            title={t(`${textKey}.title`)}
            description={t(`${textKey}.description`)}
          />
          <div className="onboarding-shell-scroll min-h-0 flex-1 overflow-y-auto px-1 pb-1 text-start">
            {step === "openrouter" && <LeavesThisComputerNotice />}
            {body}
          </div>
        </div>
      </OnboardingShell>
      {alertDialog}
    </>
  );
}
