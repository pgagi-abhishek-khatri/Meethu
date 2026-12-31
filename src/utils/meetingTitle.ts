import i18n from "../i18n";

// What the notes store calls a meeting nobody named: here it is a meeting, and a running one says so.
export function meetingTitle(title: string | null | undefined, running = false): string {
  const t = (title || "").trim();
  const unnamed =
    !t || t === "New note" || t === "Untitled Note" || t === i18n.t("notes.list.untitledNote");
  if (!unnamed) return t;
  return running ? "Live meeting" : "Untitled meeting";
}
