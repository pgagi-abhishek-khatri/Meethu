import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "./ui/useToast";
import type { RetiredModelProvider } from "../config/retiredCloudModels";
import {
  consumeRetiredModelSwitches,
  useRetiredModelSwitchStore,
} from "../stores/retiredModelSwitchStore";

const RETIRED_MESSAGE_KEYS: Record<RetiredModelProvider, string> = {
  groq: "reasoning.groq.modelRetired",
};

/** Alerts the user when a retired cloud model was switched out from under them. */
export default function RetiredModelSwitchToastListener() {
  const { t } = useTranslation();
  const { toast } = useToast();

  const switchCount = useRetiredModelSwitchStore((s) => s.events.length);

  useEffect(() => {
    if (switchCount === 0) return;
    for (const event of consumeRetiredModelSwitches()) {
      toast({
        title: t("reasoning.modelRetiredTitle"),
        description: t(RETIRED_MESSAGE_KEYS[event.provider], { from: event.from, to: event.to }),
      });
    }
  }, [switchCount, toast, t]);

  return null;
}
