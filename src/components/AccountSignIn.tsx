import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useCopilotSettings } from "./copilot/CopilotFields";
import { useSettingsStore } from "../stores/settingsStore";
import { Button } from "./ui/button";
import { ACCOUNT_STORAGE_KEY, useMeethuAccount } from "../hooks/useMeethuAccount";

const GoogleIcon = ({ className }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
    <path
      d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
      fill="#4285F4"
    />
    <path
      d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
      fill="#34A853"
    />
    <path
      d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
      fill="#FBBC05"
    />
    <path
      d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
      fill="#EA4335"
    />
  </svg>
);

// Signing in with a company account replaces typing both keys.
export default function AccountSignIn({ onSignedIn }: { onSignedIn?: () => void }) {
  const { t } = useTranslation();
  const { account, refresh } = useMeethuAccount();
  const { update } = useCopilotSettings();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const signIn = async () => {
    setBusy(true);
    setError("");
    const result = await window.electronAPI?.meethuAccountSignIn?.();
    setBusy(false);
    if (!result?.email) {
      setError(
        t(result?.error === "not_a_company_account" ? "account.notAllowed" : "account.failed")
      );
      return;
    }
    localStorage.setItem(ACCOUNT_STORAGE_KEY, result.email);
    await update({ apiKey: result.openrouterKey });
    const settings = useSettingsStore.getState();
    if (result.calendar) settings.setGcalAccounts([{ email: result.email }]);
    settings.setMeetingTranscriptionMode("providers");
    settings.setMeetingCloudTranscriptionMode("byok");
    settings.switchCloudTranscriptionProvider("meeting", "soniox");
    refresh();
    onSignedIn?.();
  };

  const signOut = async () => {
    await window.electronAPI?.meethuAccountSignOut?.();
    localStorage.removeItem(ACCOUNT_STORAGE_KEY);
    await update({ apiKey: "" });
    refresh();
  };

  if (!account?.available) return null;
  return (
    <div className="space-y-2">
      {account.email ? (
        <div className="flex items-center justify-between gap-3 text-sm">
          <span>{t("account.signedInAs", { email: account.email })}</span>
          <Button variant="outline" size="sm" onClick={() => void signOut()}>
            {t("account.signOut")}
          </Button>
        </div>
      ) : (
        <Button variant="outline" onClick={() => void signIn()} disabled={busy}>
          <GoogleIcon className="size-4" />
          {t(busy ? "account.signingIn" : "account.signIn")}
        </Button>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
