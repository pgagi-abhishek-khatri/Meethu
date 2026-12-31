import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useCopilotSettings } from "./copilot/CopilotFields";
import { useSettingsStore } from "../stores/settingsStore";
import { Button } from "./ui/button";
import { ACCOUNT_STORAGE_KEY, useMeethuAccount } from "../hooks/useMeethuAccount";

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
        <Button onClick={() => void signIn()} disabled={busy}>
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
