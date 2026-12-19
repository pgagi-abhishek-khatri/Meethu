import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { usePolicyStore } from "../stores/policyStore";
import { Sliders, UserCircle, Wrench, Keyboard, Shield, ShieldCheck, Sparkles } from "./icons";
import SidebarModal, { type SidebarItem } from "./ui/SidebarModal";
import SettingsPage, { AccountAvatar, SettingsSectionType } from "./SettingsPage";
import { useAuth } from "../hooks/useAuth";

export type { SettingsSectionType };

// Sections that no longer exist map to the nearest remaining one, so older
// deep links (ControlPanel, ProfileMenu, main-process events) keep working.
const SECTION_ALIASES: Record<string, SettingsSectionType> = {
  plansBilling: "account",
  workspace: "account",
  toneStyle: "general",
  speechToText: "copilot",
  llms: "copilot",
  copilotAudio: "copilot",
  copilotBehaviour: "copilot",
  aiModels: "copilot",
  agentConfig: "copilot",
  agentMode: "copilot",
  dictationAgent: "copilot",
  intelligence: "copilot",
  meetings: "copilot",
  noteFormatting: "copilot",
  prompts: "copilot",
  transcription: "copilot",
  uploadTranscription: "copilot",
  softwareUpdates: "system",
  privacy: "privacyData",
  permissions: "privacyData",
  developer: "system",
};

interface SettingsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialSection?: string;
}

export default function SettingsModal({ open, onOpenChange, initialSection }: SettingsModalProps) {
  const { t } = useTranslation();
  const { isSignedIn, user } = useAuth();
  const policyManaged = usePolicyStore((s) => s.managed);
  const sidebarItems: SidebarItem<SettingsSectionType>[] = useMemo(() => {
    const items: SidebarItem<SettingsSectionType>[] = [
      {
        id: "account",
        label: "Profile",
        icon: UserCircle,
        description: "Your account and sign-in",
        group: "Account",
      },
      {
        id: "general",
        label: "Preferences",
        icon: Sliders,
        description: "Theme, language, startup, notifications and microphone",
        group: "App",
      },
      {
        id: "hotkeys",
        label: "Hotkeys",
        icon: Keyboard,
        description: "Start a meeting and show or hide the copilot",
        group: "App",
      },
      {
        id: "copilot",
        label: "Copilot",
        icon: Sparkles,
        description: "Models, API key, meeting transcription, window and behaviour",
        group: "Copilot",
      },
      {
        id: "privacyData",
        label: "Privacy & data",
        icon: Shield,
        description: "What stays on this computer, recordings and permissions",
        group: "System",
      },
      {
        id: "system",
        label: "System",
        icon: Wrench,
        description: "Updates, logs, reset and about Meethu",
        group: "System",
      },
    ];
    return items;
  }, []);

  const resolveSection = (section: string | undefined): SettingsSectionType => {
    if (!section) return "account";
    return (SECTION_ALIASES[section] ?? section) as SettingsSectionType;
  };

  const [activeSection, setActiveSection] = React.useState<SettingsSectionType>(() =>
    resolveSection(initialSection)
  );
  const [prevOpen, setPrevOpen] = useState(open);

  if (open && !prevOpen && initialSection) {
    setPrevOpen(open);
    setActiveSection(resolveSection(initialSection));
  } else if (open !== prevOpen) {
    setPrevOpen(open);
  }

  return (
    <SidebarModal<SettingsSectionType>
      open={open}
      onOpenChange={onOpenChange}
      title={t("settingsModal.title")}
      sidebarItems={sidebarItems}
      activeSection={activeSection}
      onSectionChange={setActiveSection}
      header={
        isSignedIn && user ? (
          <div className="flex flex-col items-center gap-2 pb-2 text-center">
            <AccountAvatar image={user.image} name={user.name || t("settingsPage.account.user")} />
            <div className="min-w-0 w-full">
              <p dir="auto" className="text-[13px] font-semibold text-foreground truncate">
                {user.name || t("settingsPage.account.user")}
              </p>
              <p className="text-xs text-muted-foreground truncate">
                <bdi dir="ltr">{user.email}</bdi>
              </p>
            </div>
          </div>
        ) : undefined
      }
      notice={
        policyManaged
          ? {
              icon: <ShieldCheck className="h-3.5 w-3.5 shrink-0" />,
              label: t("settingsModal.managedAccount"),
              description: t("settingsModal.managedByOrg"),
            }
          : undefined
      }
    >
      <SettingsPage activeSection={activeSection} />
    </SidebarModal>
  );
}
