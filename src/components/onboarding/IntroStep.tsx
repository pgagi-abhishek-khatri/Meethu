import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Gauge, Mic } from "../icons";
import MeethuMark from "../ui/MeethuMark";

export type IntroPage = "welcome" | "listen" | "help";

const BARS = [14, 26, 40, 22, 48, 30, 18, 36, 52, 28, 16, 34, 44, 20];

function Mark() {
  return (
    <div className="intro-float relative">
      <span className="intro-halo" aria-hidden="true" />
      <span className="intro-halo intro-halo-late" aria-hidden="true" />
      <MeethuMark variant="tile" size={160} enter state="listen" className="relative" />
    </div>
  );
}

// The sign-in screen: the button, and what a company account brings with it.
export function SignInHero({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const facts = [
    { Icon: Mic, text: t("account.included") },
    { Icon: Gauge, text: t("account.weeklyLimit") },
  ];
  return (
    <div className="flex h-full flex-col items-center justify-center gap-10">
      <Mark />
      <div className="intro-rise flex flex-col items-center">{children}</div>
      <ul className="intro-rise space-y-3" style={{ animationDelay: "400ms" }}>
        {facts.map(({ Icon, text }) => (
          <li key={text} className="flex items-center gap-3 text-sm text-muted-foreground">
            <Icon className="size-4 shrink-0 text-primary" aria-hidden="true" />
            {text}
          </li>
        ))}
      </ul>
    </div>
  );
}

// The picture on each intro screen. Motion is CSS only (.intro-* in index.css) and stops for
// reduced motion.
export default function IntroStep({ page }: { page: IntroPage }) {
  const { t } = useTranslation();

  if (page === "welcome") {
    return (
      <div className="flex h-full items-center justify-center">
        <Mark />
      </div>
    );
  }

  const theirs = (
    <p className="intro-rise max-w-sm self-start rounded-2xl rounded-bl-sm bg-muted px-4 py-2.5 text-sm text-foreground">
      {t("onboarding.meethu.intro.question")}
    </p>
  );

  if (page === "listen") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-8">
        <div className="flex h-14 items-center gap-1.5" aria-hidden="true">
          {BARS.map((height, i) => (
            <span
              key={i}
              className="intro-bar w-1.5 rounded-full bg-primary"
              style={{ height, animationDelay: `${i * -90}ms` }}
            />
          ))}
        </div>
        <div className="flex w-full max-w-md flex-col gap-2">
          {theirs}
          <p
            className="intro-rise max-w-sm self-end rounded-2xl rounded-br-sm bg-primary/15 px-4 py-2.5 text-sm text-foreground"
            style={{ animationDelay: "700ms" }}
          >
            {t("onboarding.meethu.intro.reply")}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto flex h-full w-full max-w-md flex-col justify-center gap-4">
      {theirs}
      <div
        className="intro-rise intro-card rounded-2xl border border-primary/40 bg-card p-4"
        style={{ animationDelay: "800ms" }}
      >
        <div className="mb-2 flex items-center gap-2 text-xs font-medium text-muted-foreground">
          <MeethuMark size={20} state="think" />
          Meethu
        </div>
        <p className="text-sm font-medium text-foreground">{t("onboarding.meethu.intro.card")}</p>
      </div>
    </div>
  );
}
