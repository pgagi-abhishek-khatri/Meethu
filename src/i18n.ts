import i18n, { type BackendModule, type ResourceKey } from "i18next";
import { initReactI18next } from "react-i18next";
import enPrompts from "./locales/en/prompts.json";
import enTranslation from "./locales/en/translation.json";

export const SUPPORTED_UI_LANGUAGES = [
  "en",
  "ar",
  "es",
  "fr",
  "de",
  "pt",
  "it",
  "ru",
  "ja",
  "zh-CN",
  "zh-TW",
] as const;
export type UiLanguage = (typeof SUPPORTED_UI_LANGUAGES)[number];

export function normalizeUiLanguage(language: string | null | undefined): UiLanguage {
  const candidate = (language || "").trim();

  // Check full language-region code first (e.g. "zh-CN", "zh-TW")
  const normalized = candidate.replace(/_/g, "-");
  const fullMatch = SUPPORTED_UI_LANGUAGES.find(
    (lang) => lang.toLowerCase() === normalized.toLowerCase()
  );
  if (fullMatch) return fullMatch;

  // Keep in sync with src/helpers/i18nMain.js. Chinese is the only UI language
  // that is not the primary subtag; OS/browser tags must map onto zh-CN/zh-TW.
  const lower = normalized.toLowerCase();
  if (lower === "zh" || lower.startsWith("zh-")) {
    const parts = lower.split("-");
    if (parts.some((part) => part === "hant" || part === "tw" || part === "hk" || part === "mo")) {
      return "zh-TW";
    }
    return "zh-CN";
  }

  // Fall back to base language code (e.g. "en" from "en-US")
  const base = lower.split("-")[0] as UiLanguage;
  if (SUPPORTED_UI_LANGUAGES.includes(base)) {
    return base;
  }

  return "en";
}

// English is always there (it is the fallback). Another language is loaded when it is chosen: all eleven together are
// 2.5 MB in every window.
const localeFiles: BackendModule = {
  type: "backend",
  init() {},
  read(language, namespace, done) {
    import(`./locales/${language}/${namespace}.json`).then(
      (file) => done(null, file.default as ResourceKey),
      (error) => done(error, null)
    );
  },
};

const browserLanguage =
  typeof navigator !== "undefined" ? navigator.language || navigator.languages?.[0] : undefined;

const storageLanguage =
  typeof window !== "undefined" ? window.localStorage?.getItem("uiLanguage") : undefined;

const initialLanguage = normalizeUiLanguage(storageLanguage || browserLanguage || "en");

// Resolves once the chosen language is loaded: main.jsx draws the first screen after it.
export const i18nReady = i18n
  .use(localeFiles)
  .use(initReactI18next)
  .init({
    resources: { en: { translation: enTranslation, prompts: enPrompts } },
    partialBundledLanguages: true,
    lng: initialLanguage,
    fallbackLng: "en",
    ns: ["translation", "prompts"],
    defaultNS: "translation",
    interpolation: {
      escapeValue: false,
    },
    returnEmptyString: true,
    returnNull: false,
  });

export default i18n;
