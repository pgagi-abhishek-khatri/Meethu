import React from "react";
import ReactDOM from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import AppRouter from "./AppRouter.jsx";
import ErrorBoundary from "./components/ErrorBoundary.tsx";
import CleanupFailureToastListener from "./components/CleanupFailureToastListener.tsx";
import RetiredModelSwitchToastListener from "./components/RetiredModelSwitchToastListener.tsx";
import GpuPackMigrationToastListener from "./components/GpuPackMigrationToastListener.tsx";
import { I18nDirectionProvider } from "./components/I18nDirectionProvider.tsx";
import { ToastProvider } from "./components/ui/Toast.tsx";
import { SettingsProvider } from "./hooks/useSettings";
import { bindDocumentLanguage } from "./utils/i18nDocument";

import i18n, { i18nReady } from "./i18n";
// Self-hosted so it works offline and makes no network call — the "opsz" build
// carries Inter's optical-size axis, so large display text picks up the Inter
// Display shaping automatically. Declaring the face is global; only the
// onboarding surfaces actually ask for it (see .onboarding-canvas in index.css).
import "@fontsource-variable/inter/opsz.css";
import "@fontsource-variable/caveat";
import "./brandFonts";
import "./index.css";

bindDocumentLanguage(i18n, document.documentElement, import.meta.hot);

console.log("%c🦜 Meethu is listening.", "color:#FF7A59;font-weight:600");

// The copilot window is transparent: its page must be clear from the very first paint, which is when
// `ready-to-show` shows the window (before the lazy CopilotApp chunk can say so itself).
if (new URLSearchParams(window.location.search).get("copilot") === "true") {
  document.documentElement.classList.add("copilot-window");
}

const root = ReactDOM.createRoot(document.getElementById("root"));
await i18nReady; // the chosen language is its own file; English is built in, so a failure still shows the app
root.render(
  <React.StrictMode>
    <ErrorBoundary>
      <I18nextProvider i18n={i18n}>
        <I18nDirectionProvider>
          <SettingsProvider>
            <ToastProvider>
              <RetiredModelSwitchToastListener />
              <CleanupFailureToastListener />
              <GpuPackMigrationToastListener />
              <AppRouter />
            </ToastProvider>
          </SettingsProvider>
        </I18nDirectionProvider>
      </I18nextProvider>
    </ErrorBoundary>
  </React.StrictMode>
);

if (import.meta.hot) {
  import.meta.hot.accept();
}
