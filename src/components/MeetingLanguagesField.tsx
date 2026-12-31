import { useTranslation } from "react-i18next";
import registry from "../config/languageRegistry.json";
import { useSettingsStore } from "../stores/settingsStore";
import { X } from "./icons";
import LanguageSelector from "./ui/LanguageSelector";

// One entry per language: speech services do not tell "English (US)" from "English (UK)".
const LANGUAGES = [
  ...new Map(
    registry.languages
      .filter(({ code }) => code !== "auto")
      .map(({ code, label, flag }) => [code.split("-")[0], { label, flag }] as const)
      .reverse() // the first variant listed wins
  ),
]
  .map(([value, { label, flag }]) => ({ value, label: label.replace(/ \(.*\)$/, ""), flag }))
  .sort((a, b) => a.label.localeCompare(b.label));
const nameOf = (code: string) => LANGUAGES.find((l) => l.value === code)?.label ?? code;

// Every language the people in the user's meetings speak. At least one stays.
export default function MeetingLanguagesField() {
  const { t } = useTranslation();
  const picked = useSettingsStore((s) => s.meetingLanguages)
    .split(",")
    .filter(Boolean);
  const save = useSettingsStore((s) => s.setMeetingLanguages);

  return (
    <div className="flex max-w-80 flex-wrap items-center justify-end gap-1.5">
      {picked.map((code) => (
        <span
          key={code}
          className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-muted/50 ps-2.5 pe-1 text-xs"
        >
          {nameOf(code)}
          {picked.length > 1 && (
            <button
              type="button"
              aria-label={t("settings.language.removeLanguage", { language: nameOf(code) })}
              onClick={() => save(picked.filter((c) => c !== code).join(","))}
              className="rounded p-1 text-muted-foreground hover:text-foreground"
            >
              <X size={11} />
            </button>
          )}
        </span>
      ))}
      <LanguageSelector
        value=""
        placeholder={t("settings.language.addLanguage")}
        options={LANGUAGES.filter((l) => !picked.includes(l.value))}
        onChange={(code) => save([...picked, code].join(","))}
      />
    </div>
  );
}
